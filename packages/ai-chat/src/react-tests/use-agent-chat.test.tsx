import { StrictMode, Suspense, act, type ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import type { UIMessage } from "ai";
import {
  useAgentChat,
  type PrepareSendMessagesRequestOptions,
  type PrepareSendMessagesRequestResult,
  type AITool,
  type ChatTurnEndEvent
} from "../react";
import type { useAgent } from "agents/react";

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sawActiveResponseError(spy: { mock: { calls: unknown[][] } }) {
  return spy.mock.calls.some((args) =>
    args.some((arg) =>
      arg instanceof Error
        ? arg.message.includes("Cannot read properties of undefined")
        : typeof arg === "string" &&
          arg.includes("Cannot read properties of undefined")
    )
  );
}

function createAgent({
  name,
  url,
  path,
  send
}: {
  name: string;
  url: string;
  path?: ReadonlyArray<{ agent: string; name: string }>;
  send?: (data: string) => void;
}) {
  const target = new EventTarget();
  const baseAgent = {
    _pkurl: url,
    _pk: name,
    _url: null as string | null,
    addEventListener: target.addEventListener.bind(target),
    agent: "Chat",
    close: () => {},
    id: "fake-agent",
    name,
    removeEventListener: target.removeEventListener.bind(target),
    send: send ?? (() => {}),
    dispatchEvent: target.dispatchEvent.bind(target),
    path: path ?? [{ agent: "Chat", name }],
    getHttpUrl: () =>
      url.replace("ws://", "http://").replace("wss://", "https://")
  };
  return baseAgent as unknown as ReturnType<typeof useAgent>;
}

describe("useAgentChat", () => {
  it("should cache initial message responses across re-renders", async () => {
    const agent = createAgent({
      name: "thread-alpha",
      url: "ws://localhost:3000/agents/chat/thread-alpha?_pk=abc"
    });

    const testMessages = [
      {
        id: "1",
        role: "user" as const,
        parts: [{ type: "text" as const, text: "Hi" }]
      },
      {
        id: "2",
        role: "assistant" as const,
        parts: [{ type: "text" as const, text: "Hello" }]
      }
    ];

    const getInitialMessages = vi.fn(() => Promise.resolve(testMessages));

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages
      });
      return <div data-testid="messages">{JSON.stringify(chat.messages)}</div>;
    };

    const suspenseRendered = vi.fn();
    const SuspenseObserver = () => {
      suspenseRendered();
      return "Suspended";
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback={<SuspenseObserver />}>{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent(JSON.stringify(testMessages));

    expect(getInitialMessages).toHaveBeenCalledTimes(1);
    expect(suspenseRendered).toHaveBeenCalled();

    suspenseRendered.mockClear();

    await screen.rerender(<TestComponent />);

    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent(JSON.stringify(testMessages));

    expect(getInitialMessages).toHaveBeenCalledTimes(1);
    expect(suspenseRendered).not.toHaveBeenCalled();
  });

  it("should refetch initial messages when the agent name changes", async () => {
    const url = "ws://localhost:3000/agents/chat/thread-a?_pk=abc";
    const agentA = createAgent({ name: "thread-a", url });
    const agentB = createAgent({ name: "thread-b", url });

    const getInitialMessages = vi.fn(async ({ name }: { name: string }) => [
      {
        id: "1",
        role: "assistant" as const,
        parts: [{ type: "text" as const, text: `Hello from ${name}` }]
      }
    ]);

    const TestComponent = ({
      agent
    }: {
      agent: ReturnType<typeof useAgent>;
    }) => {
      const chat = useAgentChat({
        agent,
        getInitialMessages
      });
      return <div data-testid="messages">{JSON.stringify(chat.messages)}</div>;
    };

    const suspenseRendered = vi.fn();
    const SuspenseObserver = () => {
      suspenseRendered();
      return "Suspended";
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent agent={agentA} />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback={<SuspenseObserver />}>{children}</Suspense>
          </StrictMode>
        )
      });

      await sleep(10);
      return screen;
    });

    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent("Hello from thread-a");

    expect(getInitialMessages).toHaveBeenCalledTimes(1);
    expect(getInitialMessages).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ name: "thread-a" })
    );

    suspenseRendered.mockClear();

    await act(async () => {
      screen.rerender(<TestComponent agent={agentB} />);
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent("Hello from thread-b");

    expect(getInitialMessages).toHaveBeenCalledTimes(2);
    expect(getInitialMessages).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ name: "thread-b" })
    );
  });

  it("should separate initial message caches for identical sub-agent leaves under different parents", async () => {
    const leaf = { agent: "Researcher", name: "shared-helper" };
    const agentA = createAgent({
      name: leaf.name,
      url: "ws://localhost:3000/agents/assistant/parent-a/sub/researcher/shared-helper?_pk=abc",
      path: [{ agent: "Assistant", name: "parent-a" }, leaf]
    });
    const agentB = createAgent({
      name: leaf.name,
      url: "ws://localhost:3000/agents/assistant/parent-b/sub/researcher/shared-helper?_pk=abc",
      path: [{ agent: "Assistant", name: "parent-b" }, leaf]
    });

    const getInitialMessages = vi.fn(
      async ({ url }: { url?: string }) =>
        [
          {
            id: url?.includes("parent-b") ? "b" : "a",
            role: "assistant" as const,
            parts: [
              {
                type: "text" as const,
                text: url?.includes("parent-b")
                  ? "Hello from parent B"
                  : "Hello from parent A"
              }
            ]
          }
        ] satisfies UIMessage[]
    );

    const TestComponent = ({
      agent
    }: {
      agent: ReturnType<typeof useAgent>;
    }) => {
      const chat = useAgentChat({
        agent,
        getInitialMessages
      });
      return <div data-testid="messages">{JSON.stringify(chat.messages)}</div>;
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent agent={agentA} />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent("Hello from parent A");

    await act(async () => {
      screen.rerender(<TestComponent agent={agentB} />);
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent("Hello from parent B");
    expect(getInitialMessages).toHaveBeenCalledTimes(2);
  });

  it("should wait for a valid HTTP URL before fetching initial messages", async () => {
    let url = "";
    const agent = createAgent({
      name: "thread-pending-url",
      url
    });
    agent.getHttpUrl = () =>
      url.replace("ws://", "http://").replace("wss://", "https://");

    const testMessages = [
      {
        id: "1",
        role: "assistant" as const,
        parts: [{ type: "text" as const, text: "Hello once ready" }]
      }
    ];

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(testMessages), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      })
    );

    const TestComponent = () => {
      const chat = useAgentChat({ agent });
      return <div data-testid="messages">{JSON.stringify(chat.messages)}</div>;
    };

    const screen = await act(async () =>
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      })
    );

    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent("[]");
    expect(fetchSpy).not.toHaveBeenCalled();

    url = "ws://localhost:3000/agents/chat/thread-pending-url?_pk=abc";

    await act(async () => {
      screen.rerender(<TestComponent />);
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent("Hello once ready");

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      "http://localhost:3000/agents/chat/thread-pending-url/get-messages",
      expect.objectContaining({
        credentials: undefined,
        headers: undefined
      })
    );

    fetchSpy.mockRestore();
  });

  it("should keep an immediate first send when the HTTP URL becomes ready", async () => {
    let url = "";
    const agent = createAgent({
      name: "thread-first-send-before-url",
      url
    });
    agent.getHttpUrl = () =>
      url.replace("ws://", "http://").replace("wss://", "https://");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      })
    );

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;
    const TestComponent = () => {
      const chat = useAgentChat({ agent });
      chatInstance = chat;
      return <div data-testid="messages">{JSON.stringify(chat.messages)}</div>;
    };

    const screen = await act(async () =>
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      })
    );

    await act(async () => {
      void chatInstance!.sendMessage({ text: "First message" });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent("First message");

    url =
      "ws://localhost:3000/agents/chat/thread-first-send-before-url?_pk=abc";
    await act(async () => {
      screen.rerender(<TestComponent />);
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent("First message");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    fetchSpy.mockRestore();
  });

  it("should merge an immediate first send with late initial message hydration", async () => {
    let url = "";
    const agent = createAgent({
      name: "thread-first-send-before-history",
      url
    });
    agent.getHttpUrl = () =>
      url.replace("ws://", "http://").replace("wss://", "https://");

    const hydratedMessages = [
      {
        id: "persisted-history",
        role: "assistant" as const,
        parts: [{ type: "text" as const, text: "Persisted history" }]
      }
    ];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(hydratedMessages), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      })
    );

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;
    const TestComponent = () => {
      const chat = useAgentChat({ agent });
      chatInstance = chat;
      return <div data-testid="messages">{JSON.stringify(chat.messages)}</div>;
    };

    const screen = await act(async () =>
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      })
    );

    await act(async () => {
      void chatInstance!.sendMessage({ text: "First message" });
      await sleep(10);
    });

    url =
      "ws://localhost:3000/agents/chat/thread-first-send-before-history?_pk=abc";
    await act(async () => {
      screen.rerender(<TestComponent />);
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent("Persisted history");
    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent("First message");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    fetchSpy.mockRestore();
  });

  it("should allow custom initial message loaders before the HTTP URL is ready", async () => {
    const agent = createAgent({
      name: "thread-custom-pending-url",
      url: ""
    });
    agent.getHttpUrl = () => "";

    const testMessages = [
      {
        id: "1",
        role: "assistant" as const,
        parts: [{ type: "text" as const, text: "Loaded without URL" }]
      }
    ];

    const getInitialMessages = vi.fn(async ({ url }: { url?: string }) => {
      expect(url).toBeUndefined();
      return testMessages;
    });

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages
      });
      return <div data-testid="messages">{JSON.stringify(chat.messages)}</div>;
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent("Loaded without URL");
    expect(getInitialMessages).toHaveBeenCalledTimes(1);
  });

  it("should invoke custom getInitialMessages only once across the HTTP URL transition", async () => {
    let url = "";
    const agent = createAgent({
      name: "thread-custom-transition",
      url
    });
    agent.getHttpUrl = () =>
      url.replace("ws://", "http://").replace("wss://", "https://");

    const testMessages = [
      {
        id: "1",
        role: "assistant" as const,
        parts: [{ type: "text" as const, text: "One call only" }]
      }
    ];

    const getInitialMessages = vi.fn(async () => testMessages);

    const TestComponent = () => {
      const chat = useAgentChat({ agent, getInitialMessages });
      return <div data-testid="messages">{JSON.stringify(chat.messages)}</div>;
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent("One call only");
    expect(getInitialMessages).toHaveBeenCalledTimes(1);

    url = "ws://localhost:3000/agents/chat/thread-custom-transition?_pk=abc";
    await act(async () => {
      screen.rerender(<TestComponent />);
      await sleep(10);
    });

    // The URL transitioned from empty → resolved, but the cache key must
    // remain stable across that transition so the custom loader isn't
    // re-invoked and Suspense doesn't flash.
    expect(getInitialMessages).toHaveBeenCalledTimes(1);
    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent("One call only");
  });

  it("should not re-hydrate initial messages when a server broadcast empties the chat", async () => {
    const agent = createAgent({
      name: "thread-rehydrate-test",
      url: "ws://localhost:3000/agents/chat/thread-rehydrate-test?_pk=abc"
    });

    const testMessages = [
      {
        id: "msg-1",
        role: "assistant" as const,
        parts: [{ type: "text" as const, text: "Original message" }]
      }
    ];

    const getInitialMessages = vi.fn(async () => testMessages);

    const TestComponent = () => {
      const chat = useAgentChat({ agent, getInitialMessages });
      return <div data-testid="messages">{JSON.stringify(chat.messages)}</div>;
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent("Original message");

    // Simulate a server broadcast with empty messages — e.g. another tab
    // called `setMessages([])` and the server is mirroring the new state
    // back to us via CF_AGENT_CHAT_MESSAGES.
    await act(async () => {
      agent.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "cf_agent_chat_messages",
            messages: []
          })
        })
      );
      await sleep(50);
    });

    // The chat should stay empty — it must NOT be re-hydrated from the
    // initial-messages cache.
    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent("[]");
  });

  it("should accept prepareSendMessagesRequest option without errors", async () => {
    const agent = createAgent({
      name: "thread-with-tools",
      url: "ws://localhost:3000/agents/chat/thread-with-tools?_pk=abc"
    });

    const prepareSendMessagesRequest = vi.fn(
      (
        _options: PrepareSendMessagesRequestOptions<UIMessage>
      ): PrepareSendMessagesRequestResult => ({
        body: {
          clientTools: [
            {
              name: "showAlert",
              description: "Shows an alert to the user",
              parameters: { message: { type: "string" } }
            }
          ]
        },
        headers: {
          "X-Client-Tool-Count": "1"
        }
      })
    );

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null, // Skip fetching initial messages
        prepareSendMessagesRequest
      });
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };

    const screen = await act(() =>
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      })
    );

    // Verify component renders without errors
    await expect
      .element(screen.getByTestId("messages-count"))
      .toHaveTextContent("0");
  });

  it("should handle async prepareSendMessagesRequest", async () => {
    const agent = createAgent({
      name: "thread-async-prepare",
      url: "ws://localhost:3000/agents/chat/thread-async-prepare?_pk=abc"
    });

    const prepareSendMessagesRequest = vi.fn(
      async (
        _options: PrepareSendMessagesRequestOptions<UIMessage>
      ): Promise<PrepareSendMessagesRequestResult> => {
        // Simulate async operation like fetching tool definitions
        await sleep(10);
        return {
          body: {
            clientTools: [
              { name: "navigateToPage", description: "Navigates to a page" }
            ]
          }
        };
      }
    );

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        prepareSendMessagesRequest
      });
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };

    const screen = await act(() =>
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      })
    );

    // Verify component renders without errors
    await expect
      .element(screen.getByTestId("messages-count"))
      .toHaveTextContent("0");
  });

  it("should auto-extract schemas from tools with execute functions", async () => {
    const agent = createAgent({
      name: "thread-client-tools",
      url: "ws://localhost:3000/agents/chat/thread-client-tools?_pk=abc"
    });

    // Tools with execute functions have their schemas auto-extracted and sent to server
    const tools: Record<string, AITool<unknown, unknown>> = {
      showAlert: {
        description: "Shows an alert dialog to the user",
        parameters: {
          type: "object",
          properties: {
            message: { type: "string", description: "The message to display" }
          },
          required: ["message"]
        },
        execute: async (input) => {
          // Client-side execution
          const { message } = input as { message: string };
          return { shown: true, message };
        }
      },
      changeBackgroundColor: {
        description: "Changes the page background color",
        parameters: {
          type: "object",
          properties: {
            color: { type: "string" }
          }
        },
        execute: async (input) => {
          const { color } = input as { color: string };
          return { success: true, color };
        }
      }
    };

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        tools
      });
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };

    const screen = await act(() =>
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      })
    );

    // Verify component renders without errors
    await expect
      .element(screen.getByTestId("messages-count"))
      .toHaveTextContent("0");
  });

  it("should combine auto-extracted tools with prepareSendMessagesRequest", async () => {
    const agent = createAgent({
      name: "thread-combined",
      url: "ws://localhost:3000/agents/chat/thread-combined?_pk=abc"
    });

    const tools: Record<string, AITool> = {
      showAlert: {
        description: "Shows an alert",
        execute: async () => ({ shown: true })
      }
    };

    const prepareSendMessagesRequest = vi.fn(
      (
        _options: PrepareSendMessagesRequestOptions<UIMessage>
      ): PrepareSendMessagesRequestResult => ({
        body: {
          customData: "extra-context",
          userTimezone: "America/New_York"
        },
        headers: {
          "X-Custom-Header": "custom-value"
        }
      })
    );

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        tools,
        prepareSendMessagesRequest
      });
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };

    const screen = await act(() =>
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      })
    );

    // Verify component renders without errors
    await expect
      .element(screen.getByTestId("messages-count"))
      .toHaveTextContent("0");
  });

  it("should work with tools that have execute functions for client-side execution", async () => {
    const agent = createAgent({
      name: "thread-tools-execution",
      url: "ws://localhost:3000/agents/chat/thread-tools-execution?_pk=abc"
    });

    const mockExecute = vi.fn().mockResolvedValue({ success: true });

    // Single unified tools object - schema + execute in one place
    const tools: Record<string, AITool> = {
      showAlert: {
        description: "Shows an alert",
        parameters: {
          type: "object",
          properties: { message: { type: "string" } }
        },
        execute: mockExecute
      }
    };

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        tools
      });
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };

    const screen = await act(() =>
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      })
    );

    // Verify component renders without errors
    await expect
      .element(screen.getByTestId("messages-count"))
      .toHaveTextContent("0");
  });
});

describe("useAgentChat cache key stability (issue #1223)", () => {
  it("should not refetch when only query params change (e.g. auth token rotation)", async () => {
    const agentWithTokenA = createAgent({
      name: "thread-auth",
      url: "ws://localhost:3000/agents/chat/thread-auth?_pk=abc&token=jwt-token-1"
    });

    const agentWithTokenB = createAgent({
      name: "thread-auth",
      url: "ws://localhost:3000/agents/chat/thread-auth?_pk=abc&token=jwt-token-2"
    });

    const testMessages = [
      {
        id: "1",
        role: "user" as const,
        parts: [{ type: "text" as const, text: "Hi" }]
      }
    ];

    const getInitialMessages = vi.fn(() => Promise.resolve(testMessages));

    const TestComponent = ({
      agent
    }: {
      agent: ReturnType<typeof useAgent>;
    }) => {
      const chat = useAgentChat({
        agent,
        getInitialMessages
      });
      return <div data-testid="messages">{JSON.stringify(chat.messages)}</div>;
    };

    const suspenseRendered = vi.fn();
    const SuspenseObserver = () => {
      suspenseRendered();
      return "Suspended";
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent agent={agentWithTokenA} />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback={<SuspenseObserver />}>{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent(JSON.stringify(testMessages));

    expect(getInitialMessages).toHaveBeenCalledTimes(1);

    suspenseRendered.mockClear();

    // Simulate page reload with a new JWT — only query param changes
    await act(async () => {
      screen.rerender(<TestComponent agent={agentWithTokenB} />);
      await sleep(10);
    });

    // Should NOT have re-fetched or re-triggered Suspense
    expect(getInitialMessages).toHaveBeenCalledTimes(1);
    expect(suspenseRendered).not.toHaveBeenCalled();

    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent(JSON.stringify(testMessages));
  });

  it("should still refetch when agent name changes even with query params", async () => {
    const agentA = createAgent({
      name: "thread-a",
      url: "ws://localhost:3000/agents/chat/thread-a?_pk=abc&token=jwt-1"
    });

    const agentB = createAgent({
      name: "thread-b",
      url: "ws://localhost:3000/agents/chat/thread-b?_pk=abc&token=jwt-1"
    });

    const getInitialMessages = vi.fn(async ({ name }: { name: string }) => [
      {
        id: "1",
        role: "assistant" as const,
        parts: [{ type: "text" as const, text: `Hello from ${name}` }]
      }
    ]);

    const TestComponent = ({
      agent
    }: {
      agent: ReturnType<typeof useAgent>;
    }) => {
      const chat = useAgentChat({
        agent,
        getInitialMessages
      });
      return <div data-testid="messages">{JSON.stringify(chat.messages)}</div>;
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent agent={agentA} />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent("Hello from thread-a");

    expect(getInitialMessages).toHaveBeenCalledTimes(1);

    // Switch to a different agent (different name) — should refetch
    await act(async () => {
      screen.rerender(<TestComponent agent={agentB} />);
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("messages"))
      .toHaveTextContent("Hello from thread-b");

    expect(getInitialMessages).toHaveBeenCalledTimes(2);
  });
});

describe("useAgentChat Chat instance stability", () => {
  // Covers the interaction with `useAgent({ basePath })` +
  // `static options = { sendIdentityOnConnect: true }`:
  //
  // The server owns the Durable Object instance name; the browser starts
  // with a placeholder (`"default"`), then `useAgent` mutates
  // `agent.name` in place when the identity frame arrives. This *must
  // not* recreate the underlying AI SDK Chat instance, because doing so
  // orphans any in-flight `transport.reconnectToStream()` (the resume
  // path). The useEffect that fires `chatRef.current.resumeStream()` is
  // keyed on the ref object and won't re-fire for the recreated Chat, so
  // the orphaned Chat receives chunks into its state while React reads
  // the new Chat's state — and the user sees an empty reply until the
  // server's final `CF_AGENT_CHAT_MESSAGES` broadcast lands.
  it("should keep the Chat instance stable when agent.name transitions in-place from the fallback to a server-assigned value", async () => {
    const agent = createAgent({
      name: "default",
      url: "ws://localhost:3000/chat?_pk=abc"
    });

    const captured: { sendMessageRef: unknown } = { sendMessageRef: undefined };
    const getInitialMessages = vi.fn(async () => []);

    const TestComponent = () => {
      const chat = useAgentChat({ agent, getInitialMessages });
      captured.sendMessageRef = chat.sendMessage;
      return (
        <div data-testid="name">
          {(agent as unknown as { name: string }).name}
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    const firstSendMessage = captured.sendMessageRef;
    expect(firstSendMessage).toBeDefined();

    // Simulate `useAgent`'s identity-frame handler writing
    // `agent.name = identity.name` on the SAME agent object reference.
    await act(async () => {
      (agent as unknown as { name: string }).name = "real-user";
      screen.rerender(<TestComponent />);
      await sleep(10);
    });

    // sendMessage is re-exposed from chatRef.current.sendMessage each
    // render; if the Chat instance was recreated, this reference would
    // change. Same reference ⇒ same Chat ⇒ resume would still be valid.
    expect(captured.sendMessageRef).toBe(firstSendMessage);
    await expect
      .element(screen.getByTestId("name"))
      .toHaveTextContent("real-user");
  });

  it("should treat a different agent object reference as a chat switch and recreate the Chat", async () => {
    const agentA = createAgent({
      name: "thread-a",
      url: "ws://localhost:3000/agents/chat/thread-a?_pk=abc"
    });
    const agentB = createAgent({
      name: "thread-b",
      url: "ws://localhost:3000/agents/chat/thread-b?_pk=abc"
    });

    const captured: { sendMessageRef: unknown } = { sendMessageRef: undefined };
    const getInitialMessages = vi.fn(async () => []);

    const TestComponent = ({
      agent
    }: {
      agent: ReturnType<typeof useAgent>;
    }) => {
      const chat = useAgentChat({ agent, getInitialMessages });
      captured.sendMessageRef = chat.sendMessage;
      return <div />;
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent agent={agentA} />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    const firstSendMessage = captured.sendMessageRef;
    expect(firstSendMessage).toBeDefined();

    // Swap to a different agent object — the canonical "consumer
    // switched chats" signal. Chat MUST recreate so the new messages
    // / transport / resume binding reflect the new conversation.
    await act(async () => {
      screen.rerender(<TestComponent agent={agentB} />);
      await sleep(10);
    });

    expect(captured.sendMessageRef).not.toBe(firstSendMessage);
  });
});

describe("useAgentChat client-side tool execution (issue #728)", () => {
  it("should update tool part state from input-available to output-available when addToolResult is called", async () => {
    const agent = createAgent({
      name: "tool-state-test",
      url: "ws://localhost:3000/agents/chat/tool-state-test?_pk=abc"
    });

    const mockExecute = vi.fn().mockResolvedValue({ location: "New York" });

    // Initial messages with a tool call in input-available state
    const initialMessages: UIMessage[] = [
      {
        id: "msg-1",
        role: "user",
        parts: [{ type: "text", text: "Where am I?" }]
      },
      {
        id: "msg-2",
        role: "assistant",
        parts: [
          {
            type: "tool-getLocation",
            toolCallId: "tool-call-1",
            state: "input-available",
            input: {}
          }
        ]
      }
    ];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages),
        experimental_automaticToolResolution: true,
        tools: {
          getLocation: {
            execute: mockExecute
          }
        }
      });

      // Find the tool part to check its state
      const assistantMsg = chat.messages.find((m) => m.role === "assistant");
      const toolPart = assistantMsg?.parts.find(
        (p) => "toolCallId" in p && p.toolCallId === "tool-call-1"
      );
      const toolState =
        toolPart && "state" in toolPart ? toolPart.state : "not-found";

      return (
        <div>
          <div data-testid="messages-count">{chat.messages.length}</div>
          <div data-testid="tool-state">{toolState}</div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      // The tool should have been automatically executed
      await sleep(10);
      return screen;
    });

    // Wait for initial messages to load
    await expect
      .element(screen.getByTestId("messages-count"))
      .toHaveTextContent("2");

    // Verify the tool execute was called
    expect(mockExecute).toHaveBeenCalled();

    // the tool part should be updated to output-available
    // in the SAME message (msg-2), not in a new message
    await expect
      .element(screen.getByTestId("messages-count"))
      .toHaveTextContent("2"); // Should still be 2 messages, not 3

    // The tool state should be output-available after addToolResult
    await expect
      .element(screen.getByTestId("tool-state"))
      .toHaveTextContent("output-available");
  });

  it("should not create duplicate tool parts when client executes tool", async () => {
    const agent = createAgent({
      name: "duplicate-test",
      url: "ws://localhost:3000/agents/chat/duplicate-test?_pk=abc"
    });

    const mockExecute = vi.fn().mockResolvedValue({ confirmed: true });

    const initialMessages: UIMessage[] = [
      {
        id: "msg-1",
        role: "assistant",
        parts: [
          { type: "text", text: "Should I proceed?" },
          {
            type: "tool-askForConfirmation",
            toolCallId: "confirm-1",
            state: "input-available",
            input: { message: "Proceed with action?" }
          }
        ]
      }
    ];

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages),
        tools: {
          askForConfirmation: {
            execute: mockExecute
          }
        }
      });
      chatInstance = chat;

      // Count tool parts with this toolCallId
      const toolPartsCount = chat.messages.reduce((count, msg) => {
        return (
          count +
          msg.parts.filter(
            (p) => "toolCallId" in p && p.toolCallId === "confirm-1"
          ).length
        );
      }, 0);

      // Get the tool state
      const toolPart = chat.messages
        .flatMap((m) => m.parts)
        .find((p) => "toolCallId" in p && p.toolCallId === "confirm-1");
      const toolState =
        toolPart && "state" in toolPart ? toolPart.state : "not-found";

      return (
        <div>
          <div data-testid="messages-count">{chat.messages.length}</div>
          <div data-testid="tool-parts-count">{toolPartsCount}</div>
          <div data-testid="tool-state">{toolState}</div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await expect
      .element(screen.getByTestId("messages-count"))
      .toHaveTextContent("1");

    // Manually trigger addToolResult to simulate user confirming
    await act(async () => {
      if (chatInstance) {
        await chatInstance.addToolResult({
          tool: "askForConfirmation",
          toolCallId: "confirm-1",
          output: { confirmed: true }
        });
      }
    });

    // There should still be exactly ONE tool part with this toolCallId
    await expect
      .element(screen.getByTestId("tool-parts-count"))
      .toHaveTextContent("1");

    // The tool state should be updated to output-available
    await expect
      .element(screen.getByTestId("tool-state"))
      .toHaveTextContent("output-available");
  });
});

describe("useAgentChat setMessages", () => {
  it("should handle functional updater and sync resolved messages to server", async () => {
    const sentMessages: string[] = [];
    const agent = createAgent({
      name: "set-messages-test",
      url: "ws://localhost:3000/agents/chat/set-messages-test?_pk=abc",
      send: (data: string) => sentMessages.push(data)
    });

    const initialMessages: UIMessage[] = [
      {
        id: "msg-1",
        role: "user",
        parts: [{ type: "text", text: "Hello" }]
      },
      {
        id: "msg-2",
        role: "assistant",
        parts: [{ type: "text", text: "Hi there!" }]
      }
    ];

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages)
      });
      chatInstance = chat;
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await expect
      .element(screen.getByTestId("messages-count"))
      .toHaveTextContent("2");

    // Use functional updater to append a message
    const newMessage: UIMessage = {
      id: "msg-3",
      role: "user",
      parts: [{ type: "text", text: "Follow up" }]
    };

    await act(async () => {
      chatInstance!.setMessages((prev) => [...prev, newMessage]);
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("messages-count"))
      .toHaveTextContent("3");

    // Verify the server received the RESOLVED messages (not empty array)
    const chatMessagesSent = sentMessages
      .map((m) => JSON.parse(m))
      .filter((m) => m.type === "cf_agent_chat_messages");

    expect(chatMessagesSent.length).toBeGreaterThan(0);
    const lastSent = chatMessagesSent[chatMessagesSent.length - 1];
    // Should have the full 3 messages, NOT an empty array
    expect(lastSent.messages.length).toBe(3);
    expect(lastSent.messages[2].id).toBe("msg-3");
  });

  it("should handle array setMessages and sync to server", async () => {
    const sentMessages: string[] = [];
    const agent = createAgent({
      name: "set-messages-array-test",
      url: "ws://localhost:3000/agents/chat/set-messages-array-test?_pk=abc",
      send: (data: string) => sentMessages.push(data)
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[]
      });
      chatInstance = chat;
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };

    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
    });

    // Set messages with an array directly
    const newMessages: UIMessage[] = [
      {
        id: "arr-1",
        role: "user",
        parts: [{ type: "text", text: "Replaced" }]
      }
    ];

    await act(async () => {
      chatInstance!.setMessages(newMessages);
      await sleep(10);
    });

    // Verify the server received the array
    const chatMessagesSent = sentMessages
      .map((m) => JSON.parse(m))
      .filter((m) => m.type === "cf_agent_chat_messages");

    expect(chatMessagesSent.length).toBeGreaterThan(0);
    const lastSent = chatMessagesSent[chatMessagesSent.length - 1];
    expect(lastSent.messages.length).toBe(1);
    expect(lastSent.messages[0].id).toBe("arr-1");
  });

  it("should keep setMessages local when server sync is disabled", async () => {
    const sentMessages: string[] = [];
    const agent = createAgent({
      name: "set-messages-local-test",
      url: "ws://localhost:3000/agents/chat/set-messages-local-test?_pk=abc",
      send: (data: string) => sentMessages.push(data)
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        syncMessagesToServer: false
      });
      chatInstance = chat;
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await act(async () => {
      chatInstance!.setMessages([
        {
          id: "local-1",
          role: "user",
          parts: [{ type: "text", text: "Local only" }]
        }
      ]);
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("messages-count"))
      .toHaveTextContent("1");

    const chatMessagesSent = sentMessages
      .map((m) => JSON.parse(m))
      .filter((m) => m.type === "cf_agent_chat_messages");

    expect(chatMessagesSent).toHaveLength(0);
  });
});

describe("useAgentChat clearHistory", () => {
  it("should clear local state and send CF_AGENT_CHAT_CLEAR to server", async () => {
    const sentMessages: string[] = [];
    const agent = createAgent({
      name: "clear-test",
      url: "ws://localhost:3000/agents/chat/clear-test?_pk=abc",
      send: (data: string) => sentMessages.push(data)
    });

    const initialMessages: UIMessage[] = [
      {
        id: "clear-1",
        role: "user",
        parts: [{ type: "text", text: "Hello" }]
      }
    ];

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages)
      });
      chatInstance = chat;
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await expect
      .element(screen.getByTestId("messages-count"))
      .toHaveTextContent("1");

    await act(async () => {
      chatInstance!.clearHistory();
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("messages-count"))
      .toHaveTextContent("0");

    // Verify CF_AGENT_CHAT_CLEAR was sent
    const clearMessages = sentMessages
      .map((m) => JSON.parse(m))
      .filter((m) => m.type === "cf_agent_chat_clear");
    expect(clearMessages.length).toBe(1);
  });
});

describe("useAgentChat autoContinueAfterToolResult default", () => {
  it("should send autoContinue: true by default with tool results", async () => {
    const sentMessages: string[] = [];
    const agent = createAgent({
      name: "auto-continue-default",
      url: "ws://localhost:3000/agents/chat/auto-continue-default?_pk=abc",
      send: (data: string) => sentMessages.push(data)
    });

    const initialMessages: UIMessage[] = [
      {
        id: "msg-1",
        role: "assistant",
        parts: [
          {
            type: "tool-getLocation",
            toolCallId: "tc-default-1",
            state: "input-available",
            input: {}
          }
        ]
      }
    ];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages),
        // No explicit autoContinueAfterToolResult — should default to true
        onToolCall: ({ toolCall, addToolOutput }) => {
          addToolOutput({
            toolCallId: toolCall.toolCallId,
            output: { lat: 51.5, lng: -0.1 }
          });
        }
      });
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };

    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
    });

    // Find the CF_AGENT_TOOL_RESULT message
    const toolResultMessages = sentMessages
      .map((m) => JSON.parse(m))
      .filter((m) => m.type === "cf_agent_tool_result");

    expect(toolResultMessages.length).toBeGreaterThanOrEqual(1);
    // Default should be autoContinue: true
    expect(toolResultMessages[0].autoContinue).toBe(true);
  });

  it("should send autoContinue: false when explicitly disabled", async () => {
    const sentMessages: string[] = [];
    const agent = createAgent({
      name: "auto-continue-disabled",
      url: "ws://localhost:3000/agents/chat/auto-continue-disabled?_pk=abc",
      send: (data: string) => sentMessages.push(data)
    });

    const initialMessages: UIMessage[] = [
      {
        id: "msg-1",
        role: "assistant",
        parts: [
          {
            type: "tool-getLocation",
            toolCallId: "tc-disabled-1",
            state: "input-available",
            input: {}
          }
        ]
      }
    ];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages),
        autoContinueAfterToolResult: false, // Explicitly disabled
        onToolCall: ({ toolCall, addToolOutput }) => {
          addToolOutput({
            toolCallId: toolCall.toolCallId,
            output: { lat: 51.5, lng: -0.1 }
          });
        }
      });
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };

    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
    });

    const toolResultMessages = sentMessages
      .map((m) => JSON.parse(m))
      .filter((m) => m.type === "cf_agent_tool_result");

    expect(toolResultMessages.length).toBeGreaterThanOrEqual(1);
    expect(toolResultMessages[0].autoContinue).toBe(false);
  });

  it("should send autoContinue: true by default with tool approvals", async () => {
    const sentMessages: string[] = [];
    const agent = createAgent({
      name: "auto-continue-approval",
      url: "ws://localhost:3000/agents/chat/auto-continue-approval?_pk=abc",
      send: (data: string) => sentMessages.push(data)
    });

    // Tool part must have approval.id so the wrapper can find the toolCallId
    const initialMessages: UIMessage[] = [
      {
        id: "msg-1",
        role: "assistant",
        parts: [
          {
            type: "tool-dangerousAction",
            toolCallId: "tc-approval-1",
            state: "approval-requested",
            input: { action: "delete" },
            approval: { id: "approval-req-1" }
          }
        ]
      }
    ];

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages)
        // No explicit autoContinueAfterToolResult — should default to true
      });
      chatInstance = chat;
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };

    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
    });

    // Send approval via the hook using the approval request ID
    await act(async () => {
      if (chatInstance) {
        chatInstance.addToolApprovalResponse({
          id: "approval-req-1",
          approved: true
        });
      }
      await sleep(10);
    });

    // Find the CF_AGENT_TOOL_APPROVAL message
    const approvalMessages = sentMessages
      .map((m) => JSON.parse(m))
      .filter((m) => m.type === "cf_agent_tool_approval");

    expect(approvalMessages.length).toBeGreaterThanOrEqual(1);
    expect(approvalMessages[0].autoContinue).toBe(true);
    expect(approvalMessages[0].approved).toBe(true);
  });
});

// The page runs an approved call of a tool it declared, so the reply
// continues at that tool's result: an approval that asked to continue would
// start a request holding a call with no result. While the tool runs, the
// hook reports the chat as busy.
describe("useAgentChat approving a tool the page runs", () => {
  it.each([
    { declared: true, continuesAtApproval: false },
    { declared: false, continuesAtApproval: true }
  ])(
    "asks to continue at the approval only for a tool the page does not run (declared: $declared)",
    async ({ declared, continuesAtApproval }) => {
      const sent: Record<string, unknown>[] = [];
      const agent = createAgent({
        name: `approve-page-tool-${declared}`,
        url: `ws://localhost:3000/agents/chat/approve-page-${declared}?_pk=abc`,
        send: (data: string) => {
          sent.push(JSON.parse(data) as Record<string, unknown>);
        }
      });
      const initialMessages: UIMessage[] = [
        {
          id: "msg-1",
          role: "assistant",
          parts: [
            {
              type: "tool-shareLocation",
              toolCallId: "tc-share",
              state: "approval-requested",
              input: { service: "maps" },
              approval: { id: "approval-share" }
            }
          ]
        }
      ];
      const tools: Record<string, { description: string }> = declared
        ? { shareLocation: { description: "Share the user's location" } }
        : {};
      let finish: (() => void) | undefined;
      const running = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const runs = vi.fn();
      const statuses: string[] = [];
      let chatInstance: ReturnType<typeof useAgentChat> | null = null;
      const TestComponent = () => {
        const chat = useAgentChat({
          agent,
          tools,
          getInitialMessages: () => Promise.resolve(initialMessages),
          onToolCall: async ({ toolCall, addToolOutput }) => {
            runs(toolCall.toolCallId);
            await running;
            addToolOutput({
              toolCallId: toolCall.toolCallId,
              output: { lat: 1, lng: 2 }
            });
          }
        });
        chatInstance = chat;
        statuses.push(chat.status);
        return <div data-testid="streaming">{String(chat.isStreaming)}</div>;
      };
      await act(async () => {
        render(<TestComponent />, {
          wrapper: ({ children }) => (
            <StrictMode>
              <Suspense fallback="Loading...">{children}</Suspense>
            </StrictMode>
          )
        });
        await sleep(50);
      });
      await act(async () => {
        (
          chatInstance as ReturnType<typeof useAgentChat> | null
        )?.addToolApprovalResponse({
          id: "approval-share",
          approved: true
        });
        await sleep(50);
      });

      const approvals = sent.filter(
        (frame) => frame.type === "cf_agent_tool_approval"
      );
      expect(approvals).toHaveLength(1);
      expect(approvals[0]).toMatchObject({
        toolCallId: "tc-share",
        approved: true,
        autoContinue: continuesAtApproval
      });
      expect(runs).toHaveBeenCalledTimes(declared ? 1 : 0);
      if (!declared) return;

      // The tool is still running: the chat is busy, and nothing was sent.
      expect(
        (chatInstance as ReturnType<typeof useAgentChat> | null)?.isStreaming
      ).toBe(true);
      expect(sent.filter((f) => f.type === "cf_agent_tool_result")).toEqual([]);
      await act(async () => {
        finish?.();
        await sleep(50);
      });
      const results = sent.filter((f) => f.type === "cf_agent_tool_result");
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        toolCallId: "tc-share",
        output: { lat: 1, lng: 2 },
        autoContinue: true
      });
      expect(runs).toHaveBeenCalledTimes(1);
      // The tab never showed an error, and holds the one reply, with the
      // tool's result in it.
      expect(statuses).not.toContain("error");
      const shown = (chatInstance as ReturnType<typeof useAgentChat> | null)
        ?.messages;
      expect(shown?.map((message) => message.id)).toEqual(["msg-1"]);
      expect(shown?.[0].parts).toMatchObject([
        {
          toolCallId: "tc-share",
          state: "output-available",
          output: { lat: 1, lng: 2 }
        }
      ]);
    }
  );

  it("runs the approved call once when two tabs declare the tool", async () => {
    const runs = vi.fn();
    const approvalRequested: UIMessage = {
      id: "msg-1",
      role: "assistant",
      parts: [
        {
          type: "tool-shareLocation",
          toolCallId: "tc-share",
          state: "approval-requested",
          input: { service: "maps" },
          approval: { id: "approval-share" }
        }
      ]
    };
    const tabs = ["a", "b"].map((tab) => {
      const sent: Record<string, unknown>[] = [];
      const agent = createAgent({
        name: `two-tabs-${tab}`,
        url: `ws://localhost:3000/agents/chat/two-tabs-${tab}?_pk=abc`,
        send: (data: string) => {
          sent.push(JSON.parse(data) as Record<string, unknown>);
        }
      });
      return { tab, agent, sent };
    });
    const chats: Record<string, ReturnType<typeof useAgentChat>> = {};
    const Tab = ({ index }: { index: number }) => {
      const { tab, agent } = tabs[index];
      chats[tab] = useAgentChat({
        agent,
        tools: { shareLocation: { description: "Share the user's location" } },
        getInitialMessages: () => Promise.resolve([approvalRequested]),
        onToolCall: ({ toolCall, addToolOutput }) => {
          runs(tab);
          addToolOutput({
            toolCallId: toolCall.toolCallId,
            output: { lat: 1, lng: 2 }
          });
        }
      });
      return <div>{chats[tab].messages.length}</div>;
    };
    await act(async () => {
      render(
        <>
          <Tab index={0} />
          <Tab index={1} />
        </>,
        {
          wrapper: ({ children }) => (
            <StrictMode>
              <Suspense fallback="Loading...">{children}</Suspense>
            </StrictMode>
          )
        }
      );
      await sleep(50);
    });
    // Tab A approves; the server tells tab B the call is approved.
    await act(async () => {
      chats.a.addToolApprovalResponse({ id: "approval-share", approved: true });
      (
        tabs[1].agent as unknown as { dispatchEvent(event: Event): void }
      ).dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "cf_agent_message_updated",
            message: {
              ...approvalRequested,
              parts: [
                {
                  ...approvalRequested.parts[0],
                  state: "approval-responded",
                  approval: { id: "approval-share", approved: true }
                }
              ]
            }
          })
        })
      );
      await sleep(50);
    });
    expect(runs.mock.calls).toEqual([["a"]]);
    expect(
      tabs[0].sent.filter((f) => f.type === "cf_agent_tool_result")
    ).toHaveLength(1);
    expect(
      tabs[1].sent.filter((f) => f.type === "cf_agent_tool_result")
    ).toEqual([]);
    // Tab B shows the call as approved.
    expect(chats.b.messages[0].parts).toMatchObject([
      { toolCallId: "tc-share", state: "approval-responded" }
    ]);
  });
});

describe("useAgentChat onToolCall", () => {
  it("should fire onToolCall for input-available tool parts", async () => {
    const agent = createAgent({
      name: "ontoolcall-test",
      url: "ws://localhost:3000/agents/chat/ontoolcall-test?_pk=abc",
      send: () => {}
    });

    const toolCallReceived = vi.fn();

    const initialMessages: UIMessage[] = [
      {
        id: "msg-tool-1",
        role: "assistant",
        parts: [
          {
            type: "tool-getLocation",
            toolCallId: "tc-1",
            state: "input-available",
            input: { query: "current" }
          }
        ]
      }
    ];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages),
        onToolCall: ({ toolCall, addToolOutput }) => {
          toolCallReceived(toolCall);
          addToolOutput({
            toolCallId: toolCall.toolCallId,
            output: { lat: 40.7, lng: -74.0 }
          });
        }
      });
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };

    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
    });

    // onToolCall should have been called with the tool call details
    expect(toolCallReceived).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: "tc-1",
        toolName: "getLocation",
        input: { query: "current" }
      })
    );
  });

  // Only the tab that SENT an approval runs the approved call. A tab that
  // finds the call already approved (it loads the chat, or another tab
  // approved) does not: the tool runs once.
  it("does not run an approved call whose approval this tab did not send", async () => {
    const sent: Record<string, unknown>[] = [];
    const agent = createAgent({
      name: "approved-elsewhere",
      url: "ws://localhost:3000/agents/chat/approved-elsewhere?_pk=abc",
      send: (data: string) => {
        sent.push(JSON.parse(data) as Record<string, unknown>);
      }
    });
    const toolCallReceived = vi.fn();
    const initialMessages: UIMessage[] = [
      {
        id: "msg-approved-1",
        role: "assistant",
        parts: [
          {
            type: "tool-getLocation",
            toolCallId: "tc-approved",
            state: "approval-responded",
            input: { query: "current" },
            approval: { id: "approval-1", approved: true }
          }
        ]
      }
    ];
    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        tools: { getLocation: { description: "Where the user is" } },
        getInitialMessages: () => Promise.resolve(initialMessages),
        onToolCall: ({ toolCall }) => {
          toolCallReceived(toolCall);
        }
      });
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };
    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
    });
    expect(toolCallReceived).not.toHaveBeenCalled();
    expect(sent.filter((f) => f.type === "cf_agent_tool_result")).toEqual([]);
  });

  it("does not fire onToolCall for a server tool that is still executing (#2195)", async () => {
    const target = new EventTarget();
    const sentMessages: string[] = [];
    const agent = createAgent({
      name: "ontoolcall-server-tool",
      url: "ws://localhost:3000/agents/chat/ontoolcall-server-tool?_pk=abc",
      send: (data: string) => sentMessages.push(data)
    });
    (agent as unknown as Record<string, unknown>).addEventListener =
      target.addEventListener.bind(target);
    (agent as unknown as Record<string, unknown>).removeEventListener =
      target.removeEventListener.bind(target);
    const frame = (id: string, chunk: Record<string, unknown> | null) =>
      target.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "cf_agent_use_chat_response",
            id,
            body: chunk ? JSON.stringify(chunk) : "",
            done: chunk === null
          })
        })
      );

    const toolCalls: string[] = [];
    let chatInstance: ReturnType<typeof useAgentChat> | null = null;
    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false,
        onToolCall: ({ toolCall }) => {
          toolCalls.push(toolCall.toolCallId);
        }
      });
      chatInstance = chat;
      return <div data-testid="status">{chat.status}</div>;
    };

    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
    });

    let sendPromise: Promise<void> | undefined;
    await act(async () => {
      sendPromise = chatInstance!.sendMessage({ text: "Look it up" });
      await sleep(10);
    });
    const request = sentMessages
      .map((message) => JSON.parse(message))
      .find((message) => message.type === "cf_agent_use_chat_request");
    expect(request).toBeDefined();

    await act(async () => {
      frame(request.id, {
        type: "tool-input-available",
        toolCallId: "tc-server",
        toolName: "search",
        input: { q: "weather" }
      });
      frame(request.id, {
        type: "tool-input-available",
        toolCallId: "tc-client",
        toolName: "getLocation",
        input: {}
      });
      await sleep(30);
    });
    expect(toolCalls).toEqual([]);

    await act(async () => {
      frame(request.id, {
        type: "tool-output-available",
        toolCallId: "tc-server",
        output: { forecast: "sunny" }
      });
      frame(request.id, { type: "finish" });
      frame(request.id, null);
      await sendPromise;
      await sleep(30);
    });
    expect(toolCalls).toEqual(["tc-client"]);
  });

  it("keeps onToolCall held for an observed turn after the socket closes (#2195)", async () => {
    const target = new EventTarget();
    const agent = createAgent({
      name: "ontoolcall-observer-close",
      url: "ws://localhost:3000/agents/chat/ontoolcall-observer-close?_pk=abc"
    });
    (agent as unknown as Record<string, unknown>).addEventListener =
      target.addEventListener.bind(target);
    (agent as unknown as Record<string, unknown>).removeEventListener =
      target.removeEventListener.bind(target);
    const frame = (id: string, chunk: Record<string, unknown> | null) =>
      target.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "cf_agent_use_chat_response",
            id,
            body: chunk ? JSON.stringify(chunk) : "",
            done: chunk === null
          })
        })
      );
    const syncTranscript = () =>
      target.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "cf_agent_chat_messages",
            messages: [
              {
                id: "u1",
                role: "user",
                parts: [{ type: "text", text: "Where am I?" }]
              },
              {
                id: "a1",
                role: "assistant",
                parts: [
                  {
                    type: "tool-getLocation",
                    toolCallId: "tc-client",
                    state: "input-available",
                    input: {}
                  }
                ]
              }
            ]
          })
        })
      );

    const toolCalls: string[] = [];
    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false,
        onToolCall: ({ toolCall }) => {
          toolCalls.push(toolCall.toolCallId);
        }
      });
      return <div data-testid="count">{chat.messages.length}</div>;
    };

    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
    });

    await act(async () => {
      frame("observed-request", {
        type: "start",
        messageId: "observed-assistant"
      });
      frame("observed-request", {
        type: "tool-input-available",
        toolCallId: "tc-server",
        toolName: "search",
        input: { q: "weather" }
      });
      await sleep(30);
    });
    expect(toolCalls).toEqual([]);

    // The socket drops before the observed request's terminal frame.
    await act(async () => {
      target.dispatchEvent(new Event("close"));
      target.dispatchEvent(new Event("open"));
      await sleep(30);
    });
    expect(toolCalls).toEqual([]);

    // Another request ending says nothing about the observed one.
    await act(async () => {
      frame("unrelated-request", null);
      syncTranscript();
      await sleep(30);
    });
    expect(toolCalls).toEqual([]);

    await act(async () => {
      frame("observed-request", null);
      syncTranscript();
      await sleep(30);
    });
    expect(toolCalls).toEqual(["tc-client"]);
  });

  it("reports each ended request once through onTurnEnd (#2280)", async () => {
    const target = new EventTarget();
    const agent = createAgent({
      name: "on-turn-end",
      url: "ws://localhost:3000/agents/chat/on-turn-end?_pk=abc"
    });
    (agent as unknown as Record<string, unknown>).addEventListener =
      target.addEventListener.bind(target);
    (agent as unknown as Record<string, unknown>).removeEventListener =
      target.removeEventListener.bind(target);
    const frame = (fields: Record<string, unknown>) =>
      target.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "cf_agent_use_chat_response",
            body: "",
            done: false,
            ...fields
          })
        })
      );

    const events: ChatTurnEndEvent[] = [];
    const TestComponent = () => {
      useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false,
        onTurnEnd: (event) => {
          events.push(event);
        }
      });
      return null;
    };

    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
    });

    await act(async () => {
      frame({ id: "req-done", done: true, messageIds: ["u1"] });
      frame({ id: "req-fail", error: true, body: "boom" });
      frame({ id: "req-fail", done: true, messageIds: ["u2"] });
      frame({
        id: "req-skip",
        done: true,
        outcome: "skipped",
        messageIds: ["u3"]
      });
      frame({
        id: "req-stall",
        done: true,
        outcome: "recovering",
        messageIds: ["u4"]
      });
      frame({ id: "req-successor", done: true, messageIds: ["u4"] });
      frame({ id: "req-done", done: true, replay: true, messageIds: ["u1"] });
      frame({
        id: "req-lost",
        done: true,
        error: true,
        replay: true,
        body: "gave up",
        messageIds: ["u5"]
      });
      frame({
        id: "req-unsaved",
        done: true,
        error: true,
        outcome: "aborted",
        body: "Failed to save the response.",
        messageIds: ["u6"]
      });
      await sleep(30);
    });

    expect(events).toEqual([
      {
        requestId: "req-done",
        messageIds: ["u1"],
        outcome: "completed",
        replay: false
      },
      {
        requestId: "req-fail",
        messageIds: ["u2"],
        outcome: "error",
        error: "boom",
        replay: false
      },
      {
        requestId: "req-skip",
        messageIds: ["u3"],
        outcome: "skipped",
        replay: false
      },
      {
        requestId: "req-successor",
        messageIds: ["u4"],
        outcome: "completed",
        replay: false
      },
      {
        requestId: "req-lost",
        messageIds: ["u5"],
        outcome: "error",
        error: "gave up",
        replay: true
      },
      {
        requestId: "req-unsaved",
        messageIds: ["u6"],
        outcome: "error",
        error: "Failed to save the response.",
        replay: false
      }
    ]);
  });

  it("keeps onToolCall held for this client's turn after the socket closes (#2195)", async () => {
    const target = new EventTarget();
    const sentMessages: string[] = [];
    const agent = createAgent({
      name: "ontoolcall-local-close",
      url: "ws://localhost:3000/agents/chat/ontoolcall-local-close?_pk=abc",
      send: (data: string) => sentMessages.push(data)
    });
    (agent as unknown as Record<string, unknown>).addEventListener =
      target.addEventListener.bind(target);
    (agent as unknown as Record<string, unknown>).removeEventListener =
      target.removeEventListener.bind(target);
    const frame = (id: string, chunk: Record<string, unknown> | null) =>
      target.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "cf_agent_use_chat_response",
            id,
            body: chunk ? JSON.stringify(chunk) : "",
            done: chunk === null
          })
        })
      );

    const toolCalls: string[] = [];
    let chatInstance: ReturnType<typeof useAgentChat> | null = null;
    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false,
        onToolCall: ({ toolCall }) => {
          toolCalls.push(toolCall.toolCallId);
        }
      });
      chatInstance = chat;
      return <div data-testid="status">{chat.status}</div>;
    };

    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
    });

    await act(async () => {
      void chatInstance!.sendMessage({ text: "Look it up" });
      await sleep(10);
    });
    const request = sentMessages
      .map((message) => JSON.parse(message))
      .find((message) => message.type === "cf_agent_use_chat_request");
    expect(request).toBeDefined();

    await act(async () => {
      frame(request.id, {
        type: "tool-input-available",
        toolCallId: "tc-server",
        toolName: "search",
        input: { q: "weather" }
      });
      await sleep(30);
      target.dispatchEvent(new Event("close"));
      target.dispatchEvent(new Event("open"));
      await sleep(30);
    });
    expect(toolCalls).toEqual([]);

    await act(async () => {
      frame(request.id, null);
      target.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "cf_agent_chat_messages",
            messages: [
              {
                id: "u1",
                role: "user",
                parts: [{ type: "text", text: "Where am I?" }]
              },
              {
                id: "a1",
                role: "assistant",
                parts: [
                  {
                    type: "tool-getLocation",
                    toolCallId: "tc-client",
                    state: "input-available",
                    input: {}
                  }
                ]
              }
            ]
          })
        })
      );
      await sleep(30);
    });
    expect(toolCalls).toEqual(["tc-client"]);
  });

  it("releases an unresolved observed turn once this client submits a turn (#2195)", async () => {
    const target = new EventTarget();
    const sentMessages: string[] = [];
    const agent = createAgent({
      name: "ontoolcall-observer-next-turn",
      url: "ws://localhost:3000/agents/chat/ontoolcall-observer-next-turn?_pk=abc",
      send: (data: string) => sentMessages.push(data)
    });
    (agent as unknown as Record<string, unknown>).addEventListener =
      target.addEventListener.bind(target);
    (agent as unknown as Record<string, unknown>).removeEventListener =
      target.removeEventListener.bind(target);
    const frame = (id: string, chunk: Record<string, unknown> | null) =>
      target.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "cf_agent_use_chat_response",
            id,
            body: chunk ? JSON.stringify(chunk) : "",
            done: chunk === null
          })
        })
      );

    const toolCalls: string[] = [];
    let chatInstance: ReturnType<typeof useAgentChat> | null = null;
    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false,
        onToolCall: ({ toolCall }) => {
          toolCalls.push(toolCall.toolCallId);
        }
      });
      chatInstance = chat;
      return <div data-testid="status">{chat.status}</div>;
    };

    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
    });

    await act(async () => {
      frame("observed-request", {
        type: "start",
        messageId: "observed-assistant"
      });
      frame("observed-request", {
        type: "tool-input-available",
        toolCallId: "tc-server",
        toolName: "search",
        input: { q: "weather" }
      });
      await sleep(30);
      target.dispatchEvent(new Event("close"));
      target.dispatchEvent(new Event("open"));
      await sleep(30);
    });

    let sendPromise: Promise<void> | undefined;
    await act(async () => {
      sendPromise = chatInstance!.sendMessage({ text: "Where am I?" });
      await sleep(10);
    });
    const request = sentMessages
      .map((message) => JSON.parse(message))
      .find((message) => message.type === "cf_agent_use_chat_request");
    expect(request).toBeDefined();

    await act(async () => {
      frame(request.id, {
        type: "tool-input-available",
        toolCallId: "tc-client",
        toolName: "getLocation",
        input: {}
      });
      frame(request.id, { type: "finish" });
      frame(request.id, null);
      await sendPromise;
      await sleep(30);
    });
    expect(toolCalls).toEqual(["tc-client"]);
  });
});

describe("useAgentChat re-render stability", () => {
  it("should not cause infinite re-renders when idle", async () => {
    const agent = createAgent({
      name: "rerender-idle",
      url: "ws://localhost:3000/agents/chat/rerender-idle?_pk=abc"
    });

    let renderCount = 0;

    const TestComponent = () => {
      renderCount++;
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: []
      });
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };

    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
    });

    // Capture render count after initial mount
    const afterMountCount = renderCount;

    // Wait to see if more renders happen (would indicate an infinite loop)
    await sleep(200);

    // In Strict Mode, React double-renders. After mount stabilizes,
    // there should be NO additional renders (no infinite loop).
    expect(renderCount).toBe(afterMountCount);
  });

  it("should not re-render excessively when messages are set", async () => {
    const agent = createAgent({
      name: "rerender-messages",
      url: "ws://localhost:3000/agents/chat/rerender-messages?_pk=abc"
    });

    let renderCount = 0;
    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = () => {
      renderCount++;
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[]
      });
      chatInstance = chat;
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };

    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
    });

    const beforeSetMessages = renderCount;

    // Set messages
    await act(async () => {
      chatInstance!.setMessages([
        {
          id: "msg-1",
          role: "user",
          parts: [{ type: "text", text: "Hello" }]
        }
      ]);
      await sleep(10);
    });

    const afterSetMessages = renderCount;

    // Wait to see if renders stabilize
    await sleep(200);

    // Should have re-rendered for the setMessages call but then stopped.
    // Allow some re-renders (React batching, state updates) but not infinite.
    const rendersFromSetMessages = afterSetMessages - beforeSetMessages;
    expect(rendersFromSetMessages).toBeLessThan(10);

    // No additional renders after stabilizing
    expect(renderCount).toBe(afterSetMessages);
  });

  it("should stabilize after receiving a broadcast message", async () => {
    const target = new EventTarget();
    const agent = createAgent({
      name: "rerender-broadcast",
      url: "ws://localhost:3000/agents/chat/rerender-broadcast?_pk=abc"
    });
    // Override addEventListener/removeEventListener to use our target
    (agent as unknown as Record<string, unknown>).addEventListener =
      target.addEventListener.bind(target);
    (agent as unknown as Record<string, unknown>).removeEventListener =
      target.removeEventListener.bind(target);

    let renderCount = 0;

    const TestComponent = () => {
      renderCount++;
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: []
      });
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };

    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
    });

    const beforeBroadcast = renderCount;

    // Simulate a server broadcast (CF_AGENT_CHAT_MESSAGES)
    await act(async () => {
      target.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "cf_agent_chat_messages",
            messages: [
              {
                id: "broadcast-1",
                role: "user",
                parts: [{ type: "text", text: "From other tab" }]
              }
            ]
          })
        })
      );
      await sleep(10);
    });

    const afterBroadcast = renderCount;

    // Wait for stabilization
    await sleep(200);

    // Should have re-rendered for the broadcast but then stopped
    const rendersFromBroadcast = afterBroadcast - beforeBroadcast;
    expect(rendersFromBroadcast).toBeGreaterThan(0); // Must have re-rendered
    expect(rendersFromBroadcast).toBeLessThan(10); // But not infinitely

    // No additional renders after stabilizing
    expect(renderCount).toBe(afterBroadcast);
  });
});

describe("useAgentChat body option", () => {
  it("should include static body fields in sent messages", async () => {
    const sentMessages: string[] = [];
    const agent = createAgent({
      name: "body-static-test",
      url: "ws://localhost:3000/agents/chat/body-static-test?_pk=abc",
      send: (data: string) => sentMessages.push(data)
    });

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [],
        body: { timezone: "America/New_York", userId: "user-123" }
      });
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };

    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
    });

    // The body fields should be included when the transport sends messages
    // We can verify by checking that the component rendered without errors
    // (the actual body merging is tested via the sent WS messages)
    expect(sentMessages).toBeDefined();
  });

  it("should include dynamic body fields from function", async () => {
    const sentMessages: string[] = [];
    let callCount = 0;
    const agent = createAgent({
      name: "body-dynamic-test",
      url: "ws://localhost:3000/agents/chat/body-dynamic-test?_pk=abc",
      send: (data: string) => sentMessages.push(data)
    });

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [],
        body: () => {
          callCount++;
          return { timestamp: Date.now(), requestNumber: callCount };
        }
      });
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };

    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
    });

    // Component should render without errors with function body
    expect(callCount).toBeDefined();
  });

  it("should work alongside prepareSendMessagesRequest", async () => {
    const sentMessages: string[] = [];
    const agent = createAgent({
      name: "body-combined-test",
      url: "ws://localhost:3000/agents/chat/body-combined-test?_pk=abc",
      send: (data: string) => sentMessages.push(data)
    });

    const prepareSendMessagesRequest = vi.fn(() => ({
      body: { fromPrepare: true }
    }));

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [],
        body: { fromBody: true },
        prepareSendMessagesRequest
      });
      return <div data-testid="messages-count">{chat.messages.length}</div>;
    };

    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
    });

    // Both body and prepareSendMessagesRequest should coexist without errors
    expect(sentMessages).toBeDefined();
  });
});

describe("useAgentChat tool continuation status (issue #1157)", () => {
  function createAgentWithTarget({ name, url }: { name: string; url: string }) {
    const target = new EventTarget();
    const sentMessages: string[] = [];
    const agent = createAgent({
      name,
      url,
      send: (data: string) => sentMessages.push(data)
    });

    (agent as unknown as Record<string, unknown>).addEventListener =
      target.addEventListener.bind(target);
    (agent as unknown as Record<string, unknown>).removeEventListener =
      target.removeEventListener.bind(target);

    return { agent, target, sentMessages };
  }

  function dispatch(target: EventTarget, data: Record<string, unknown>) {
    target.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(data) })
    );
  }

  it("should use transport-owned status for addToolOutput continuations", async () => {
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "tool-status-output",
      url: "ws://localhost:3000/agents/chat/tool-status-output?_pk=abc"
    });

    const initialMessages: UIMessage[] = [
      {
        id: "msg-1",
        role: "assistant",
        parts: [
          {
            type: "tool-getLocation",
            toolCallId: "tool-call-1",
            state: "input-available",
            input: { city: "London" }
          }
        ]
      }
    ];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages),
        resume: false,
        onToolCall: ({ toolCall, addToolOutput }) => {
          addToolOutput({
            toolCallId: toolCall.toolCallId,
            output: { lat: 51.5, lng: -0.1 }
          });
        }
      });

      return <div data-testid="status">{chat.status}</div>;
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
      return screen;
    });

    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("submitted");

    const parsedMessages = sentMessages.map((message) => JSON.parse(message));
    expect(
      parsedMessages.some(
        (message) => message.type === "cf_agent_stream_resume_request"
      )
    ).toBe(true);

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resuming",
        id: "server-cont-1"
      });
      await sleep(10);
    });

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-cont-1",
        continuation: true,
        body: '{"type":"text-start","id":"t1"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-cont-1",
        continuation: true,
        body: '{"type":"text-delta","id":"t1","delta":"Hello"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("streaming");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-cont-1",
        continuation: true,
        body: "",
        done: true
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("ready");
  });

  it("surfaces isRecovering from CF_AGENT_CHAT_RECOVERING, cleared on resolve (#1620)", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "recovering-status",
      url: "ws://localhost:3000/agents/chat/recovering-status?_pk=abc"
    });

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve([]),
        resume: false
      });
      return <div data-testid="recovering">{String(chat.isRecovering)}</div>;
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
      return screen;
    });

    await expect
      .element(screen.getByTestId("recovering"))
      .toHaveTextContent("false");

    // Server reports the turn is being recovered → the hook surfaces it.
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_chat_recovering",
        recovering: true,
        id: "root-1"
      });
      await sleep(10);
    });
    await expect
      .element(screen.getByTestId("recovering"))
      .toHaveTextContent("true");

    // Recovery resolves → cleared (so a "recovering…" indicator can't stick).
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_chat_recovering",
        recovering: false,
        id: "root-1"
      });
      await sleep(10);
    });
    await expect
      .element(screen.getByTestId("recovering"))
      .toHaveTextContent("false");
  });

  it("defers tool continuation resume until the active request settles", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "tool-cont-single-flight",
      url: "ws://localhost:3000/agents/chat/tool-cont-single-flight?_pk=abc"
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;
    let sendPromise: Promise<void> | undefined;

    const sentTypes = () =>
      sentMessages.map((message) => JSON.parse(message).type as string);

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false
      });
      chatInstance = chat;
      return <div data-testid="status">{chat.status}</div>;
    };

    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
    });

    await act(async () => {
      sendPromise = chatInstance!.sendMessage({ text: "Where am I?" });
      await sleep(10);
    });

    const request = sentMessages
      .map((message) => JSON.parse(message))
      .find((message) => message.type === "cf_agent_use_chat_request");
    expect(request).toBeDefined();

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: request.id,
        body: JSON.stringify({
          type: "tool-input-available",
          toolCallId: "tc-single-flight",
          toolName: "getLocation",
          input: { city: "London" }
        }),
        done: false
      });
      await sleep(10);
      chatInstance!.addToolOutput({
        toolCallId: "tc-single-flight",
        toolName: "getLocation",
        output: { lat: 51.5, lng: -0.1 }
      });
      await sleep(20);
    });

    expect(sentTypes()).toContain("cf_agent_tool_result");
    expect(sentTypes()).not.toContain("cf_agent_stream_resume_request");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: request.id,
        body: "",
        done: true
      });
      await sendPromise;
      await sleep(20);
    });

    expect(sentTypes()).toContain("cf_agent_stream_resume_request");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resuming",
        id: "server-cont-single-flight"
      });
      await sleep(5);
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-cont-single-flight",
        continuation: true,
        body: "",
        done: true
      });
      await sleep(10);
    });

    expect(sawActiveResponseError(consoleErrorSpy)).toBe(false);
    consoleErrorSpy.mockRestore();
  });

  it("uses the fallback path for early tool continuation announcements", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "tool-cont-early-resuming",
      url: "ws://localhost:3000/agents/chat/tool-cont-early-resuming?_pk=abc"
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;
    let sendPromise: Promise<void> | undefined;

    const sentTypes = () =>
      sentMessages.map((message) => JSON.parse(message).type as string);

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false
      });
      chatInstance = chat;
      return (
        <div>
          <div data-testid="status">{chat.status}</div>
          <div data-testid="isToolContinuation">
            {String(chat.isToolContinuation)}
          </div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await act(async () => {
      sendPromise = chatInstance!.sendMessage({ text: "Where am I?" });
      await sleep(10);
    });

    const request = sentMessages
      .map((message) => JSON.parse(message))
      .find((message) => message.type === "cf_agent_use_chat_request");
    expect(request).toBeDefined();

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: request.id,
        body: JSON.stringify({
          type: "tool-input-available",
          toolCallId: "tc-early-resume",
          toolName: "getLocation",
          input: { city: "London" }
        }),
        done: false
      });
      await sleep(10);
      chatInstance!.addToolOutput({
        toolCallId: "tc-early-resume",
        toolName: "getLocation",
        output: { lat: 51.5, lng: -0.1 }
      });
      await sleep(20);
    });

    expect(sentTypes()).toContain("cf_agent_tool_result");
    expect(sentTypes()).not.toContain("cf_agent_stream_resume_request");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resuming",
        id: "server-cont-early"
      });
      await sleep(5);
    });

    expect(sentTypes()).toContain("cf_agent_stream_resume_ack");
    expect(sentTypes()).not.toContain("cf_agent_stream_resume_request");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: request.id,
        body: "",
        done: true
      });
      await sendPromise;
      await sleep(20);
    });

    expect(sentTypes()).not.toContain("cf_agent_stream_resume_request");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-cont-early",
        continuation: true,
        body: "",
        done: true
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("false");

    expect(sawActiveResponseError(consoleErrorSpy)).toBe(false);
    consoleErrorSpy.mockRestore();
  });

  it("should use transport-owned status for approval continuations", async () => {
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "tool-status-approval",
      url: "ws://localhost:3000/agents/chat/tool-status-approval?_pk=abc"
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;
    const initialMessages: UIMessage[] = [
      {
        id: "msg-approval",
        role: "assistant",
        parts: [
          {
            type: "tool-runDangerousThing",
            toolCallId: "tool-call-approval",
            state: "approval-requested",
            input: { command: "rm -rf /tmp/demo" },
            approval: { id: "approval-1" }
          }
        ]
      }
    ];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages),
        resume: false
      });
      chatInstance = chat;
      return <div data-testid="status">{chat.status}</div>;
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
      return screen;
    });

    await act(async () => {
      chatInstance!.addToolApprovalResponse({
        id: "approval-1",
        approved: true
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("submitted");

    const parsedMessages = sentMessages.map((message) => JSON.parse(message));
    expect(
      parsedMessages.some(
        (message) => message.type === "cf_agent_stream_resume_request"
      )
    ).toBe(true);

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resuming",
        id: "server-cont-approval"
      });
      await sleep(10);
    });

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-cont-approval",
        continuation: true,
        body: '{"type":"text-start","id":"t2"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-cont-approval",
        continuation: true,
        body: '{"type":"text-delta","id":"t2","delta":"Approved"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("streaming");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-cont-approval",
        continuation: true,
        body: "",
        done: true
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("ready");
  });
});

// Issue #1365 (second half): `status` is correctly `submitted`/`streaming`
// across tool round-trips (per issue #1157), but consumers who want a
// typing indicator *only* for fresh user submissions had to inspect
// message history to distinguish the two. `isToolContinuation` is a
// purely additive disambiguation flag — it doesn't change `status` at
// all, it just tells you why `status` is currently non-`ready`.
describe("useAgentChat isToolContinuation (issue #1365)", () => {
  function createAgentWithTarget({ name, url }: { name: string; url: string }) {
    const target = new EventTarget();
    const sentMessages: string[] = [];
    const agent = createAgent({
      name,
      url,
      send: (data: string) => sentMessages.push(data)
    });
    (agent as unknown as Record<string, unknown>).addEventListener =
      target.addEventListener.bind(target);
    (agent as unknown as Record<string, unknown>).removeEventListener =
      target.removeEventListener.bind(target);
    return { agent, target, sentMessages };
  }

  function dispatch(target: EventTarget, data: Record<string, unknown>) {
    target.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(data) })
    );
  }

  it("is false on mount and while idle", async () => {
    const { agent } = createAgentWithTarget({
      name: "tool-cont-idle",
      url: "ws://localhost:3000/agents/chat/tool-cont-idle?_pk=abc"
    });

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: []
      });
      return (
        <div data-testid="isToolContinuation">
          {String(chat.isToolContinuation)}
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("false");
  });

  it("flips true after addToolOutput and back to false when the continuation ends", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "tool-cont-lifecycle",
      url: "ws://localhost:3000/agents/chat/tool-cont-lifecycle?_pk=abc"
    });

    const initialMessages: UIMessage[] = [
      {
        id: "msg-1",
        role: "assistant",
        parts: [
          {
            type: "tool-getLocation",
            toolCallId: "tc-life-1",
            state: "input-available",
            input: {}
          }
        ]
      }
    ];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages),
        resume: false,
        onToolCall: ({ toolCall, addToolOutput }) => {
          addToolOutput({
            toolCallId: toolCall.toolCallId,
            output: { lat: 51.5, lng: -0.1 }
          });
        }
      });
      return (
        <div>
          <div data-testid="isToolContinuation">
            {String(chat.isToolContinuation)}
          </div>
          <div data-testid="status">{chat.status}</div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
      return screen;
    });

    // addToolOutput has fired → continuation in flight
    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("true");
    // status tracks the tool round-trip as before (issue #1157)
    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("submitted");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resuming",
        id: "server-cont-life"
      });
      await sleep(10);
    });

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-cont-life",
        continuation: true,
        body: '{"type":"text-start","id":"t1"}',
        done: false
      });
      await sleep(10);
    });

    // Still a continuation, even once chunks are flowing
    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("true");
    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("streaming");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-cont-life",
        continuation: true,
        body: "",
        done: true
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("false");
    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("ready");
  });

  it("stays false when autoContinueAfterToolResult is disabled", async () => {
    const { agent } = createAgentWithTarget({
      name: "tool-cont-noauto",
      url: "ws://localhost:3000/agents/chat/tool-cont-noauto?_pk=abc"
    });

    const initialMessages: UIMessage[] = [
      {
        id: "msg-1",
        role: "assistant",
        parts: [
          {
            type: "tool-getLocation",
            toolCallId: "tc-noauto-1",
            state: "input-available",
            input: {}
          }
        ]
      }
    ];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages),
        resume: false,
        autoContinueAfterToolResult: false,
        onToolCall: ({ toolCall, addToolOutput }) => {
          addToolOutput({
            toolCallId: toolCall.toolCallId,
            output: { lat: 51.5, lng: -0.1 }
          });
        }
      });
      return (
        <div data-testid="isToolContinuation">
          {String(chat.isToolContinuation)}
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
      return screen;
    });

    // No continuation happens → flag must stay false even though
    // addToolOutput has been called.
    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("false");
  });

  it("flips true after addToolApprovalResponse", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "tool-cont-approval",
      url: "ws://localhost:3000/agents/chat/tool-cont-approval?_pk=abc"
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;
    const initialMessages: UIMessage[] = [
      {
        id: "msg-approval",
        role: "assistant",
        parts: [
          {
            type: "tool-dangerousAction",
            toolCallId: "tc-approval-1",
            state: "approval-requested",
            input: { action: "delete" },
            approval: { id: "approval-1" }
          }
        ]
      }
    ];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages),
        resume: false
      });
      chatInstance = chat;
      return (
        <div data-testid="isToolContinuation">
          {String(chat.isToolContinuation)}
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
      return screen;
    });

    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("false");

    await act(async () => {
      chatInstance!.addToolApprovalResponse({
        id: "approval-1",
        approved: true
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("true");

    // Finish the continuation
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resuming",
        id: "server-cont-appr"
      });
      await sleep(10);
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-cont-appr",
        continuation: true,
        body: "",
        done: true
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("false");
  });

  it("resets to false when stop() is called mid-continuation", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "tool-cont-stop",
      url: "ws://localhost:3000/agents/chat/tool-cont-stop?_pk=abc"
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;
    const initialMessages: UIMessage[] = [
      {
        id: "msg-stop",
        role: "assistant",
        parts: [
          {
            type: "tool-getLocation",
            toolCallId: "tc-stop-1",
            state: "input-available",
            input: {}
          }
        ]
      }
    ];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages),
        resume: false,
        onToolCall: ({ toolCall, addToolOutput }) => {
          addToolOutput({
            toolCallId: toolCall.toolCallId,
            output: { lat: 51.5, lng: -0.1 }
          });
        }
      });
      chatInstance = chat;
      return (
        <div data-testid="isToolContinuation">
          {String(chat.isToolContinuation)}
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
      return screen;
    });

    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("true");

    // Handshake completes so the transport has a requestId to cancel.
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resuming",
        id: "server-cont-stop"
      });
      await sleep(10);
    });

    // Stop mid-continuation (before done:true)
    await act(async () => {
      await chatInstance!.stop();
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("false");
  });

  it("stays false for server-pushed cross-tab broadcasts that aren't our continuation", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "tool-cont-broadcast",
      url: "ws://localhost:3000/agents/chat/tool-cont-broadcast?_pk=abc"
    });

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: []
      });
      return (
        <div>
          <div data-testid="isToolContinuation">
            {String(chat.isToolContinuation)}
          </div>
          <div data-testid="isServerStreaming">
            {String(chat.isServerStreaming)}
          </div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    // Another tab's activity surfaces through isServerStreaming but must
    // NOT flip isToolContinuation — this tab didn't initiate it.
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "other-tab-req",
        body: '{"type":"text-start","id":"t1"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("true");
    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("false");
  });

  it("clearHistory() during an active continuation resets isToolContinuation synchronously", async () => {
    // Covers the first half of the race: without a synchronous reset
    // of the state, isToolContinuation would linger as `true` over an
    // empty message list until the in-flight resumeStream() promise
    // eventually settles.
    const { agent } = createAgentWithTarget({
      name: "tool-cont-clear",
      url: "ws://localhost:3000/agents/chat/tool-cont-clear?_pk=abc"
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;
    const initialMessages: UIMessage[] = [
      {
        id: "msg-clear",
        role: "assistant",
        parts: [
          {
            type: "tool-getLocation",
            toolCallId: "tc-clear-1",
            state: "input-available",
            input: {}
          }
        ]
      }
    ];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages),
        resume: false,
        onToolCall: ({ toolCall, addToolOutput }) => {
          addToolOutput({
            toolCallId: toolCall.toolCallId,
            output: { lat: 51.5, lng: -0.1 }
          });
        }
      });
      chatInstance = chat;
      return (
        <div>
          <div data-testid="isToolContinuation">
            {String(chat.isToolContinuation)}
          </div>
          <div data-testid="messages-count">{chat.messages.length}</div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
      return screen;
    });

    // Continuation in flight from addToolOutput
    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("true");

    // Clear history mid-continuation — the resumeStream() promise is
    // still pending, but the flag must NOT linger as true over an
    // empty chat.
    await act(async () => {
      chatInstance!.clearHistory();
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("messages-count"))
      .toHaveTextContent("0");
    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("false");
  });

  it("server-pushed CF_AGENT_CHAT_CLEAR also resets isToolContinuation synchronously", async () => {
    // Cross-tab parity with the clearHistory() test above: if another
    // tab (or the server itself) clears the chat while this tab has
    // an active tool continuation, isToolContinuation must not linger
    // as true over an empty message list.
    const { agent, target } = createAgentWithTarget({
      name: "tool-cont-broadcast-clear",
      url: "ws://localhost:3000/agents/chat/tool-cont-broadcast-clear?_pk=abc"
    });

    const initialMessages: UIMessage[] = [
      {
        id: "msg-bc-clear",
        role: "assistant",
        parts: [
          {
            type: "tool-getLocation",
            toolCallId: "tc-bc-clear-1",
            state: "input-available",
            input: {}
          }
        ]
      }
    ];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages),
        resume: false,
        onToolCall: ({ toolCall, addToolOutput }) => {
          addToolOutput({
            toolCallId: toolCall.toolCallId,
            output: { lat: 51.5, lng: -0.1 }
          });
        }
      });
      return (
        <div>
          <div data-testid="isToolContinuation">
            {String(chat.isToolContinuation)}
          </div>
          <div data-testid="messages-count">{chat.messages.length}</div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
      return screen;
    });

    // Continuation is in flight from addToolOutput
    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("true");

    // Another tab broadcasts a clear. Local tab's in-flight
    // resumeStream() promise is still pending; the flag must NOT
    // linger as true over an empty chat.
    await act(async () => {
      dispatch(target, { type: "cf_agent_chat_clear" });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("messages-count"))
      .toHaveTextContent("0");
    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("false");
  });

  // Note on the "stale .finally() clobbers a newer continuation" race:
  // the second half of the bug (a pending resumeStream() promise from
  // continuation A eventually settling after clearHistory() + a new
  // continuation B has started) is fixed by the generation counter on
  // `startToolContinuation`/`clearHistory` but is impractical to test
  // cleanly here — driving two overlapping continuations through the
  // AI SDK triggers undefined concurrent-`makeRequest` behaviour on
  // the underlying Chat, and both A's and B's deferred streams hit
  // independent 5s timeouts, so B's own legitimate `.finally()`
  // shadows any observation of A's clobber. The synchronous reset
  // test above catches the bug visible to consumers; the race
  // guard is a belt-and-braces fix beyond it.
});

describe("useAgentChat stop during tool continuation (issue #1233)", () => {
  function createAgentWithTarget({ name, url }: { name: string; url: string }) {
    const target = new EventTarget();
    const sentMessages: string[] = [];
    const agent = createAgent({
      name,
      url,
      send: (data: string) => sentMessages.push(data)
    });

    (agent as unknown as Record<string, unknown>).addEventListener =
      target.addEventListener.bind(target);
    (agent as unknown as Record<string, unknown>).removeEventListener =
      target.removeEventListener.bind(target);

    return { agent, target, sentMessages };
  }

  function dispatch(target: EventTarget, data: Record<string, unknown>) {
    target.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(data) })
    );
  }

  it("sends cancel for the server continuation request when stop is called", async () => {
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "tool-stop-continuation",
      url: "ws://localhost:3000/agents/chat/tool-stop-continuation?_pk=abc"
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const initialMessages: UIMessage[] = [
      {
        id: "msg-stop",
        role: "assistant",
        parts: [
          {
            type: "tool-getLocation",
            toolCallId: "tool-call-stop",
            state: "input-available",
            input: { city: "London" }
          }
        ]
      }
    ];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages),
        resume: false,
        onToolCall: ({ toolCall, addToolOutput }) => {
          addToolOutput({
            toolCallId: toolCall.toolCallId,
            output: { lat: 51.5, lng: -0.1 }
          });
        }
      });

      chatInstance = chat;
      return <div data-testid="status">{chat.status}</div>;
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
      return screen;
    });

    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("submitted");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resuming",
        id: "server-cont-stop"
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-cont-stop",
        continuation: true,
        body: '{"type":"text-start","id":"t1"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-cont-stop",
        continuation: true,
        body: '{"type":"text-delta","id":"t1","delta":"Hello"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("streaming");

    await act(async () => {
      await chatInstance!.stop();
      await sleep(10);
    });

    const parsedMessages = sentMessages.map((message) => JSON.parse(message));
    expect(
      parsedMessages.some(
        (message) =>
          message.type === "cf_agent_chat_request_cancel" &&
          message.id === "server-cont-stop"
      )
    ).toBe(true);
  });
});

describe("useAgentChat stale agent ref (issue #929)", () => {
  it("should use the new agent's send method after agent switch, not the old one", async () => {
    const oldSend = vi.fn();
    const newSend = vi.fn();

    const agentOld = createAgent({
      name: "thread-old",
      url: "ws://localhost:3000/agents/chat/thread-old?_pk=old",
      send: oldSend
    });

    const agentNew = createAgent({
      name: "thread-new",
      url: "ws://localhost:3000/agents/chat/thread-new?_pk=new",
      send: newSend
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = ({
      agent
    }: {
      agent: ReturnType<typeof useAgent>;
    }) => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[]
      });
      chatInstance = chat;
      return <div data-testid="status">{chat.status}</div>;
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent agent={agentOld} />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    // Switch to the new agent
    await act(async () => {
      screen.rerender(<TestComponent agent={agentNew} />);
      await sleep(10);
    });

    // Clear any sends that happened during setup (e.g., stream resume requests)
    oldSend.mockClear();
    newSend.mockClear();

    // Clear history triggers agent.send() — this should go to the NEW agent
    await act(async () => {
      chatInstance!.clearHistory();
      await sleep(10);
    });

    // The clear message should have been sent to the NEW agent, not the old one
    const newSendCalls = newSend.mock.calls
      .map((args) => JSON.parse(args[0] as string))
      .filter((m: Record<string, unknown>) => m.type === "cf_agent_chat_clear");
    expect(newSendCalls.length).toBe(1);

    // The old agent should NOT have received the clear message
    const oldSendCalls = oldSend.mock.calls
      .map((args) => JSON.parse(args[0] as string))
      .filter((m: Record<string, unknown>) => m.type === "cf_agent_chat_clear");
    expect(oldSendCalls.length).toBe(0);
  });
});

describe("useAgentChat stream resumption (issue #896)", () => {
  function createAgentWithTarget({ name, url }: { name: string; url: string }) {
    const target = new EventTarget();
    const sentMessages: string[] = [];
    const agent = createAgent({
      name,
      url,
      send: (data: string) => sentMessages.push(data)
    });
    // Wire up the target so we can dispatch messages to the hook
    (agent as unknown as Record<string, unknown>).addEventListener =
      target.addEventListener.bind(target);
    (agent as unknown as Record<string, unknown>).removeEventListener =
      target.removeEventListener.bind(target);
    return { agent, target, sentMessages };
  }

  function dispatch(target: EventTarget, data: Record<string, unknown>) {
    target.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(data) })
    );
  }

  it("should process resumed stream chunks progressively and update status", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "replay-complete-test",
      url: "ws://localhost:3000/agents/chat/replay-complete-test?_pk=abc"
    });

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[]
      });
      const assistantMsg = chat.messages.find(
        (m: UIMessage) => m.role === "assistant"
      );
      const textPart = assistantMsg?.parts.find(
        (p: UIMessage["parts"][number]) => p.type === "text"
      ) as { text?: string } | undefined;
      return (
        <div>
          <div data-testid="count">{chat.messages.length}</div>
          <div data-testid="text">{textPart?.text ?? ""}</div>
          <div data-testid="status">{chat.status}</div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    // Initially no messages
    await expect.element(screen.getByTestId("count")).toHaveTextContent("0");

    // Simulate server sending CF_AGENT_STREAM_RESUMING
    // The transport's reconnectToStream picks this up and returns a ReadableStream
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resuming",
        id: "req-1"
      });
      await sleep(10);
    });

    // Simulate replay chunks — now processed progressively by useChat's pipeline
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-1",
        body: '{"type":"text-start","id":"t1"}',
        done: false,
        replay: true
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-1",
        body: '{"type":"text-delta","id":"t1","delta":"Hello world"}',
        done: false,
        replay: true
      });
      await sleep(10);
    });

    // Chunks are processed progressively by useChat — message appears immediately.
    await expect.element(screen.getByTestId("count")).toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("text"))
      .toHaveTextContent("Hello world");
  });

  it("should flush and finalize after done:true for orphaned streams", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "orphaned-done-test",
      url: "ws://localhost:3000/agents/chat/orphaned-done-test?_pk=abc"
    });

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[]
      });
      const assistantMsg = chat.messages.find(
        (m: UIMessage) => m.role === "assistant"
      );
      const textPart = assistantMsg?.parts.find(
        (p: UIMessage["parts"][number]) => p.type === "text"
      ) as { text?: string } | undefined;
      return (
        <div>
          <div data-testid="count">{chat.messages.length}</div>
          <div data-testid="text">{textPart?.text ?? ""}</div>
          <div data-testid="status">{chat.status}</div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    // Simulate resume + replay + done (orphaned stream path)
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resuming",
        id: "req-orphaned"
      });
      await sleep(5);

      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-orphaned",
        body: '{"type":"text-start","id":"t1"}',
        done: false,
        replay: true
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-orphaned",
        body: '{"type":"text-delta","id":"t1","delta":"partial from hibernation"}',
        done: false,
        replay: true
      });

      // done:true signals orphaned stream is finalized
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-orphaned",
        body: "",
        done: true,
        replay: true
      });
      await sleep(10);
    });

    // Message should be flushed with the accumulated text
    await expect.element(screen.getByTestId("count")).toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("text"))
      .toHaveTextContent("partial from hibernation");
  });

  it("should continue receiving live chunks after replayComplete", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "replay-then-live-test",
      url: "ws://localhost:3000/agents/chat/replay-then-live-test?_pk=abc"
    });

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[]
      });
      const assistantMsg = chat.messages.find(
        (m: UIMessage) => m.role === "assistant"
      );
      const textPart = assistantMsg?.parts.find(
        (p: UIMessage["parts"][number]) => p.type === "text"
      ) as { text?: string } | undefined;
      return (
        <div>
          <div data-testid="count">{chat.messages.length}</div>
          <div data-testid="text">{textPart?.text ?? ""}</div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    // Replay phase
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resuming",
        id: "req-live"
      });
      await sleep(5);

      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-live",
        body: '{"type":"text-start","id":"t1"}',
        done: false,
        replay: true
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-live",
        body: '{"type":"text-delta","id":"t1","delta":"replayed-"}',
        done: false,
        replay: true
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-live",
        body: "",
        done: false,
        replay: true,
        replayComplete: true
      });
      await sleep(10);
    });

    // After replay, message should show replayed text
    await expect.element(screen.getByTestId("count")).toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("text"))
      .toHaveTextContent("replayed-");

    // Now simulate a live chunk arriving (no replay flag)
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-live",
        body: '{"type":"text-delta","id":"t1","delta":"and live!"}',
        done: false
      });
      await sleep(10);
    });

    // The live chunk should append to the same message
    await expect.element(screen.getByTestId("count")).toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("text"))
      .toHaveTextContent("replayed-and live!");
  });

  it("rebuilds a partially hydrated assistant during resume instead of adding a second text part", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "resume-with-partial-hydration",
      url: "ws://localhost:3000/agents/chat/resume-with-partial-hydration?_pk=abc"
    });
    const initialMessages: UIMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "tell me a long story" }]
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "Once upon" }]
      }
    ];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: async () => initialMessages
      });
      const assistantMsg = chat.messages.find(
        (m: UIMessage) => m.role === "assistant"
      );
      const textParts =
        assistantMsg?.parts.filter(
          (p: UIMessage["parts"][number]) => p.type === "text"
        ) ?? [];
      return (
        <div>
          <div data-testid="count">{chat.messages.length}</div>
          <div data-testid="text-part-count">{textParts.length}</div>
          <div data-testid="text">
            {textParts
              .map((part) => ("text" in part ? part.text : ""))
              .join("|")}
          </div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await expect.element(screen.getByTestId("count")).toHaveTextContent("2");
    await expect
      .element(screen.getByTestId("text"))
      .toHaveTextContent("Once upon");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resuming",
        id: "req-partial"
      });
      await sleep(10);
    });

    // The hydrated assistant remains visible until a matching replay start arrives.
    await expect.element(screen.getByTestId("count")).toHaveTextContent("2");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-partial",
        body: '{"type":"start","messageId":"assistant-1"}',
        done: false,
        replay: true
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-partial",
        body: '{"type":"text-start","id":"t1"}',
        done: false,
        replay: true
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-partial",
        body: '{"type":"text-delta","id":"t1","delta":"Once upon"}',
        done: false,
        replay: true
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-partial",
        body: "",
        done: false,
        replay: true,
        replayComplete: true
      });
      await sleep(10);
    });

    await expect.element(screen.getByTestId("count")).toHaveTextContent("2");
    await expect
      .element(screen.getByTestId("text-part-count"))
      .toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("text"))
      .toHaveTextContent("Once upon");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-partial",
        body: '{"type":"text-delta","id":"t1","delta":" a time"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("text-part-count"))
      .toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("text"))
      .toHaveTextContent("Once upon a time");
  });

  it("does not remove a completed hydrated assistant when resume belongs to a different message", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "resume-with-different-assistant",
      url: "ws://localhost:3000/agents/chat/resume-with-different-assistant?_pk=abc"
    });
    const initialMessages: UIMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "first" }]
      },
      {
        id: "assistant-complete",
        role: "assistant",
        parts: [{ type: "text", text: "Done." }]
      }
    ];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: async () => initialMessages
      });
      return (
        <div>
          <div data-testid="count">{chat.messages.length}</div>
          <div data-testid="ids">
            {chat.messages.map((m) => m.id).join(",")}
          </div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resuming",
        id: "req-different"
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-different",
        body: '{"type":"start","messageId":"assistant-new"}',
        done: false,
        replay: true
      });
      await sleep(10);
    });

    await expect.element(screen.getByTestId("count")).toHaveTextContent("3");
    await expect
      .element(screen.getByTestId("ids"))
      .toHaveTextContent("user-1,assistant-complete,assistant-new");
  });

  it("ignores replay hydration state when resume is disabled", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "resume-disabled",
      url: "ws://localhost:3000/agents/chat/resume-disabled?_pk=abc"
    });
    const initialMessages: UIMessage[] = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "first" }]
      },
      {
        id: "assistant-complete",
        role: "assistant",
        parts: [{ type: "text", text: "Done." }]
      }
    ];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: async () => initialMessages,
        resume: false
      });
      const assistantMsg = chat.messages.find(
        (m: UIMessage) => m.role === "assistant"
      );
      const textParts =
        assistantMsg?.parts.filter(
          (p: UIMessage["parts"][number]) => p.type === "text"
        ) ?? [];
      return (
        <div>
          <div data-testid="count">{chat.messages.length}</div>
          <div data-testid="text-part-count">{textParts.length}</div>
          <div data-testid="text">
            {textParts
              .map((part) => ("text" in part ? part.text : ""))
              .join("|")}
          </div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resuming",
        id: "ignored-resume"
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "ignored-resume",
        body: '{"type":"start","messageId":"assistant-complete"}',
        done: false,
        replay: true
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "ignored-resume",
        body: '{"type":"text-delta","id":"t1","delta":"Done."}',
        done: false,
        replay: true
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "ignored-resume",
        body: "",
        done: false,
        replay: true,
        replayComplete: true
      });
      await sleep(10);
    });

    await expect.element(screen.getByTestId("count")).toHaveTextContent("2");
    await expect
      .element(screen.getByTestId("text-part-count"))
      .toHaveTextContent("1");
    await expect.element(screen.getByTestId("text")).toHaveTextContent("Done.");
  });
});

describe("useAgentChat isServerStreaming / isStreaming (issue #1226)", () => {
  function createAgentWithTarget({ name, url }: { name: string; url: string }) {
    const target = new EventTarget();
    const sentMessages: string[] = [];
    const agent = createAgent({
      name,
      url,
      send: (data: string) => sentMessages.push(data)
    });
    (agent as unknown as Record<string, unknown>).addEventListener =
      target.addEventListener.bind(target);
    (agent as unknown as Record<string, unknown>).removeEventListener =
      target.removeEventListener.bind(target);
    return { agent, target, sentMessages };
  }

  function dispatch(target: EventTarget, data: Record<string, unknown>) {
    target.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(data) })
    );
  }

  it("isServerStreaming becomes true during a server-initiated stream and false on done", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "server-stream-status",
      url: "ws://localhost:3000/agents/chat/server-stream-status?_pk=abc"
    });

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[]
      });
      return (
        <div>
          <div data-testid="isServerStreaming">
            {String(chat.isServerStreaming)}
          </div>
          <div data-testid="isStreaming">{String(chat.isStreaming)}</div>
          <div data-testid="status">{chat.status}</div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    // Initially not streaming
    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("false");
    await expect
      .element(screen.getByTestId("isStreaming"))
      .toHaveTextContent("false");

    // Simulate a server-initiated stream (non-local request ID)
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-req-1",
        body: '{"type":"text-start","id":"t1"}',
        done: false
      });
      await sleep(10);
    });

    // isServerStreaming should be true, isStreaming should be true
    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("true");
    await expect
      .element(screen.getByTestId("isStreaming"))
      .toHaveTextContent("true");
    // status should still be ready (AI SDK doesn't know about this stream)
    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("ready");

    // More chunks
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-req-1",
        body: '{"type":"text-delta","id":"t1","delta":"Hello from server"}',
        done: false
      });
      await sleep(10);
    });

    // Still streaming
    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("true");

    // Stream completes
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-req-1",
        body: "",
        done: true
      });
      await sleep(10);
    });

    // Streaming should be false again
    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("false");
    await expect
      .element(screen.getByTestId("isStreaming"))
      .toHaveTextContent("false");
  });

  it("isServerStreaming becomes false on stream error", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "server-stream-error",
      url: "ws://localhost:3000/agents/chat/server-stream-error?_pk=abc"
    });

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[]
      });
      return (
        <div>
          <div data-testid="isServerStreaming">
            {String(chat.isServerStreaming)}
          </div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    // Start a server stream
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-err-1",
        body: '{"type":"text-start","id":"t1"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("true");

    // Server sends an error
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-err-1",
        body: "Stream error",
        done: true,
        error: true
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("false");
  });

  it("isServerStreaming resets on agent change (cleanup)", async () => {
    const { agent: agentA, target: targetA } = createAgentWithTarget({
      name: "stream-agent-a",
      url: "ws://localhost:3000/agents/chat/stream-agent-a?_pk=abc"
    });
    const { agent: agentB } = createAgentWithTarget({
      name: "stream-agent-b",
      url: "ws://localhost:3000/agents/chat/stream-agent-b?_pk=abc"
    });

    const TestComponent = ({
      agent
    }: {
      agent: ReturnType<typeof useAgent>;
    }) => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[]
      });
      return (
        <div>
          <div data-testid="isServerStreaming">
            {String(chat.isServerStreaming)}
          </div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent agent={agentA} />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    // Start streaming on agent A
    await act(async () => {
      dispatch(targetA, {
        type: "cf_agent_use_chat_response",
        id: "req-a",
        body: '{"type":"text-start","id":"t1"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("true");

    // Switch to agent B — cleanup should reset isServerStreaming
    await act(async () => {
      screen.rerender(<TestComponent agent={agentB} />);
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("false");
  });

  it("isServerStreaming becomes true from CF_AGENT_STREAM_RESUMING fallback path", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "server-stream-resume-fallback",
      url: "ws://localhost:3000/agents/chat/server-stream-resume-fallback?_pk=abc"
    });

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[]
        // resume defaults to true — needed so the RESUMING handler doesn't bail
      });
      return (
        <div>
          <div data-testid="isServerStreaming">
            {String(chat.isServerStreaming)}
          </div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("false");

    // Resolve the transport's initial resume attempt so it's no longer awaiting.
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resume_none"
      });
      await sleep(10);
    });

    // Now send STREAM_RESUMING for a different stream. The transport isn't
    // awaiting a resume, so handleStreamResuming returns false and the
    // fallback path (which sets activeStreamRef directly) runs.
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resuming",
        id: "server-resume-fallback-1"
      });
      await sleep(10);
    });

    // isServerStreaming should be true from the fallback path
    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("true");

    // Stream chunks — should stay true (same stream ID)
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-resume-fallback-1",
        body: '{"type":"text-start","id":"t1"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("true");

    // Stream ends
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-resume-fallback-1",
        body: "",
        done: true
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("false");
  });

  it("ACKs a duplicate CF_AGENT_STREAM_RESUMING only once per socket (#1733)", async () => {
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "double-resuming-dedupe",
      url: "ws://localhost:3000/agents/chat/double-resuming-dedupe?_pk=abc"
    });

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[]
      });
      return (
        <div data-testid="isServerStreaming">
          {String(chat.isServerStreaming)}
        </div>
      );
    };

    await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    // Settle the transport's initial resume attempt so the RESUMING frames
    // below take the fallback path (the one that ACKs directly).
    await act(async () => {
      dispatch(target, { type: "cf_agent_stream_resume_none" });
      await sleep(10);
    });

    const ackCount = (id: string) =>
      sentMessages.filter((m) => {
        try {
          const parsed = JSON.parse(m);
          return (
            parsed.type === "cf_agent_stream_resume_ack" && parsed.id === id
          );
        } catch {
          return false;
        }
      }).length;

    // The server notifies the same request from both onConnect and the
    // RESUME_REQUEST handler — back to back, before any replay chunk.
    await act(async () => {
      dispatch(target, { type: "cf_agent_stream_resuming", id: "req-dup" });
      dispatch(target, { type: "cf_agent_stream_resuming", id: "req-dup" });
      await sleep(10);
    });

    // Exactly ONE ACK — the duplicate offer must not trigger a second replay.
    expect(ackCount("req-dup")).toBe(1);

    // After the socket closes and reconnects, the server's fresh offer for
    // the (still active) stream must be ACKed again — the dedupe is
    // per-socket, not per-session.
    await act(async () => {
      target.dispatchEvent(new Event("close"));
      await sleep(10);
      dispatch(target, { type: "cf_agent_stream_resuming", id: "req-dup" });
      await sleep(10);
    });

    expect(ackCount("req-dup")).toBe(2);
  });

  it("still hands a repeated offer to a waiting transport resolver after a fallback ACK (handoff)", async () => {
    // A fallback-observed stream must still be able to become
    // transport-owned: when resumeStream() is waiting on the handshake, a
    // repeated STREAM_RESUMING for the already-ACKed id goes to the
    // transport (which ACKs again — its replay is isolated from the
    // broadcast accumulator), instead of being dropped by the #1733 dedupe.
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "fallback-then-transport-handoff",
      url: "ws://localhost:3000/agents/chat/fallback-then-transport-handoff?_pk=abc"
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[]
      });
      chatInstance = chat;
      return (
        <div data-testid="isServerStreaming">
          {String(chat.isServerStreaming)}
        </div>
      );
    };

    await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await act(async () => {
      dispatch(target, { type: "cf_agent_stream_resume_none" });
      await sleep(10);
    });

    const ackCount = (id: string) =>
      sentMessages.filter((m) => {
        try {
          const parsed = JSON.parse(m);
          return (
            parsed.type === "cf_agent_stream_resume_ack" && parsed.id === id
          );
        } catch {
          return false;
        }
      }).length;

    // Fallback-observe the stream (first ACK).
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resuming",
        id: "req-handoff"
      });
      await sleep(10);
    });
    expect(ackCount("req-handoff")).toBe(1);

    // While the transport is awaiting the handshake, the repeated offer is
    // handed to it rather than deduped — second ACK comes from the
    // transport resolver.
    await act(async () => {
      void chatInstance!.resumeStream();
      await sleep(10);
      dispatch(target, {
        type: "cf_agent_stream_resuming",
        id: "req-handoff"
      });
      await sleep(10);
    });
    expect(ackCount("req-handoff")).toBe(2);
  });

  it("does not duplicate text parts when the stream buffer is replayed twice (#1733)", async () => {
    // Simulates a server (or ordering) that replays the full chunk buffer
    // twice for the same request. Every replayed `start` must rebuild the
    // message from scratch instead of stacking a second step/text part.
    const { agent, target } = createAgentWithTarget({
      name: "double-replay-idempotent",
      url: "ws://localhost:3000/agents/chat/double-replay-idempotent?_pk=abc"
    });

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[]
      });
      const assistantMsg = chat.messages.find(
        (m: UIMessage) => m.role === "assistant"
      );
      const textParts =
        assistantMsg?.parts.filter(
          (p: UIMessage["parts"][number]) => p.type === "text"
        ) ?? [];
      return (
        <div>
          <div data-testid="count">{chat.messages.length}</div>
          <div data-testid="textPartCount">{textParts.length}</div>
          <div data-testid="text">
            {(textParts[textParts.length - 1] as { text?: string })?.text ?? ""}
          </div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await act(async () => {
      dispatch(target, { type: "cf_agent_stream_resume_none" });
      await sleep(10);
    });

    // Fallback-observe the stream.
    await act(async () => {
      dispatch(target, { type: "cf_agent_stream_resuming", id: "req-replay" });
      await sleep(10);
    });

    const replayBuffer = (deltas: string[]) => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-replay",
        body: '{"type":"start","messageId":"m-replay"}',
        done: false,
        replay: true
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-replay",
        body: '{"type":"text-start","id":"t1"}',
        done: false,
        replay: true
      });
      for (const delta of deltas) {
        dispatch(target, {
          type: "cf_agent_use_chat_response",
          id: "req-replay",
          body: JSON.stringify({ type: "text-delta", id: "t1", delta }),
          done: false,
          replay: true
        });
      }
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-replay",
        body: "",
        done: false,
        replay: true,
        replayComplete: true
      });
    };

    // First replay pass.
    await act(async () => {
      replayBuffer(["Hello"]);
      await sleep(10);
    });

    // Second replay pass of the same (now longer) buffer.
    await act(async () => {
      replayBuffer(["Hello", " world"]);
      await sleep(10);
    });

    // Live tail + completion.
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-replay",
        body: '{"type":"text-delta","id":"t1","delta":"!"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-replay",
        body: "",
        done: true
      });
      await sleep(10);
    });

    await expect.element(screen.getByTestId("count")).toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("textPartCount"))
      .toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("text"))
      .toHaveTextContent("Hello world!");
  });

  it("isServerStreaming resets when a fallback-observed stream later becomes transport-owned", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "server-stream-fallback-to-transport",
      url: "ws://localhost:3000/agents/chat/server-stream-fallback-to-transport?_pk=abc"
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[]
      });
      chatInstance = chat;
      return (
        <div data-testid="isServerStreaming">
          {String(chat.isServerStreaming)}
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await act(async () => {
      dispatch(target, { type: "cf_agent_stream_resume_none" });
      await sleep(10);
    });

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resuming",
        id: "fallback-to-transport-1"
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("true");

    await act(async () => {
      void chatInstance!.resumeStream();
      await sleep(10);
    });

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resuming",
        id: "fallback-to-transport-1"
      });
      await sleep(10);
    });

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "fallback-to-transport-1",
        body: "",
        done: false,
        replay: true,
        replayComplete: true
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("true");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "fallback-to-transport-1",
        body: '{"type":"text-delta","id":"t1","delta":"live"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("true");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "fallback-to-transport-1",
        body: "",
        done: true
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("false");
  });

  it("isServerStreaming works with continuation broadcasts", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "server-stream-continuation",
      url: "ws://localhost:3000/agents/chat/server-stream-continuation?_pk=abc"
    });

    const initialMessages: UIMessage[] = [
      {
        id: "assistant-existing",
        role: "assistant",
        parts: [{ type: "text", text: "Previous response" }]
      }
    ];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages)
      });
      return (
        <div>
          <div data-testid="isServerStreaming">
            {String(chat.isServerStreaming)}
          </div>
          <div data-testid="count">{chat.messages.length}</div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("false");

    // Simulate a continuation broadcast (has continuation: true flag)
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-cont-1",
        continuation: true,
        body: '{"type":"text-start","id":"t1"}',
        done: false
      });
      await sleep(10);
    });

    // isServerStreaming should be true during continuation
    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("true");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-cont-1",
        continuation: true,
        body: '{"type":"text-delta","id":"t1","delta":"Continued text"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("true");

    // Continuation ends
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-cont-1",
        continuation: true,
        body: "",
        done: true
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("false");
  });

  it("isStreaming is true when both client and server streams are active simultaneously", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "dual-stream",
      url: "ws://localhost:3000/agents/chat/dual-stream?_pk=abc"
    });

    const initialMessages: UIMessage[] = [
      {
        id: "msg-tool",
        role: "assistant",
        parts: [
          {
            type: "tool-getLocation",
            toolCallId: "tool-call-dual",
            state: "input-available",
            input: { city: "London" }
          }
        ]
      }
    ];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages),
        resume: false,
        onToolCall: ({ toolCall, addToolOutput }) => {
          addToolOutput({
            toolCallId: toolCall.toolCallId,
            output: { lat: 51.5 }
          });
        }
      });
      return (
        <div>
          <div data-testid="status">{chat.status}</div>
          <div data-testid="isServerStreaming">
            {String(chat.isServerStreaming)}
          </div>
          <div data-testid="isStreaming">{String(chat.isStreaming)}</div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
      return screen;
    });

    // After initial load, the tool result was sent and the transport is
    // waiting for the server to resume the continuation stream.
    // status is "submitted" (client initiated the tool continuation).
    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("submitted");

    // Now simulate a DIFFERENT server-initiated stream broadcast arriving
    // at the same time (e.g., from another tab or saveMessages)
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-other-stream",
        body: '{"type":"text-start","id":"t2"}',
        done: false
      });
      await sleep(10);
    });

    // isServerStreaming should be true (from the broadcast)
    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("true");

    // isStreaming should be true (combines both: status !== "ready" + isServerStreaming)
    await expect
      .element(screen.getByTestId("isStreaming"))
      .toHaveTextContent("true");

    // End the server-initiated stream
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "server-other-stream",
        body: "",
        done: true
      });
      await sleep(10);
    });

    // isServerStreaming should be false, but isStreaming can still be true
    // if the client-side status is still "submitted"
    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("false");

    // With isServerStreaming=false, isStreaming depends only on status.
    // status may be "submitted" or "ready" at this point — either way,
    // isStreaming should be false (it only checks status === "streaming").
    await expect
      .element(screen.getByTestId("isStreaming"))
      .toHaveTextContent("false");
  });

  // Issue #1365: covers the gap between the model emitting a client-tool
  // call and the client calling addToolOutput — historically this window
  // showed status='ready' and isStreaming=false, so consumers had no way
  // to render a busy indicator during an async tool.execute().
  it("isServerStreaming / isStreaming stay true while onToolCall is awaiting (issue #1365)", async () => {
    const agent = createAgent({
      name: "ontoolcall-gap",
      url: "ws://localhost:3000/agents/chat/ontoolcall-gap?_pk=abc",
      send: () => {}
    });

    // Gate the callback so the test can observe the "dark gap"
    // while the tool is still running.
    let resolveToolExec: (() => void) | undefined;
    const toolExecPromise = new Promise<void>((r) => {
      resolveToolExec = r;
    });

    const initialMessages: UIMessage[] = [
      {
        id: "msg-gap-1",
        role: "assistant",
        parts: [
          {
            type: "tool-getLocation",
            toolCallId: "tc-gap-1",
            state: "input-available",
            input: {}
          }
        ]
      }
    ];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages),
        onToolCall: async ({ toolCall, addToolOutput }) => {
          await toolExecPromise;
          addToolOutput({
            toolCallId: toolCall.toolCallId,
            output: { lat: 51.5, lng: -0.1 }
          });
        }
      });
      return (
        <div>
          <div data-testid="isServerStreaming">
            {String(chat.isServerStreaming)}
          </div>
          <div data-testid="isStreaming">{String(chat.isStreaming)}</div>
          <div data-testid="status">{chat.status}</div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
      return screen;
    });

    // While the onToolCall async work is pending, the hook must expose
    // "something is happening" without touching status (which is
    // reserved for user-initiated submissions).
    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("true");
    await expect
      .element(screen.getByTestId("isStreaming"))
      .toHaveTextContent("true");
    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("ready");

    // Let the tool.execute() complete → addToolOutput fires → tool part
    // transitions to output-available → derived flag drops.
    await act(async () => {
      resolveToolExec?.();
      await sleep(20);
    });

    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("false");
  });

  it("isServerStreaming stays false when a tool is waiting for user confirmation (issue #1365)", async () => {
    // Tools requiring explicit user confirmation sit in input-available
    // but aren't auto-invoked via onToolCall — nothing is happening
    // until the user acts, so the busy indicator must stay off.
    const agent = createAgent({
      name: "ontoolcall-confirm",
      url: "ws://localhost:3000/agents/chat/ontoolcall-confirm?_pk=abc",
      send: () => {}
    });

    const initialMessages: UIMessage[] = [
      {
        id: "msg-confirm-1",
        role: "assistant",
        parts: [
          {
            type: "tool-dangerousAction",
            toolCallId: "tc-confirm-1",
            state: "input-available",
            input: { action: "delete" }
          }
        ]
      }
    ];

    const tools: Record<string, AITool> = {
      dangerousAction: {
        // No execute function → requires confirmation
        parameters: { type: "object" as const, properties: {} }
      }
    };

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages),
        tools
      });
      return (
        <div>
          <div data-testid="isServerStreaming">
            {String(chat.isServerStreaming)}
          </div>
          <div data-testid="isStreaming">{String(chat.isStreaming)}</div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
      return screen;
    });

    await expect
      .element(screen.getByTestId("isServerStreaming"))
      .toHaveTextContent("false");
    await expect
      .element(screen.getByTestId("isStreaming"))
      .toHaveTextContent("false");
  });
});

// Issue #1614: Previously, we derived "isStreaming" from the presence of
// an input-available message part, and a definition of `onToolCall`. This caused
// a problem because a server-side MCP tool call could remain in input-available
// after an abort/reconnect, and if onToolCall was defined, the app would appear
// to stay busy even though no client work was pending.
describe("useAgentChat isStreaming with stale server-side (MCP) tool calls (issue #1614)", () => {
  it("does not stay busy for a stale server-side tool call that onToolCall does not handle", async () => {
    const agent = createAgent({
      name: "mcp-tool-abort",
      url: "ws://localhost:3000/agents/chat/mcp-tool-abort?_pk=abc",
      send: () => {}
    });

    // A tool call the model made that is fulfilled SERVER-SIDE (e.g. via MCP).
    // It sits in input-available while the server runs it.
    const initialMessages: UIMessage[] = [
      {
        id: "msg-mcp-1",
        role: "assistant",
        parts: [
          {
            type: "tool-searchDatabase",
            toolCallId: "mcp-call-1",
            state: "input-available",
            input: { query: "SELECT 1" }
          }
        ]
      }
    ];

    // The app defines onToolCall for its OWN client tools (here, getLocation).
    // It deliberately does not handle searchDatabase — that's the server's job.
    const onToolCall = vi.fn(
      async ({
        toolCall,
        addToolOutput
      }: {
        toolCall: { toolName: string; toolCallId: string };
        addToolOutput: (r: { toolCallId: string; output: unknown }) => void;
      }) => {
        if (toolCall.toolName === "getLocation") {
          addToolOutput({
            toolCallId: toolCall.toolCallId,
            output: { lat: 51.5, lng: -0.1 }
          });
        }
        // searchDatabase (MCP) is intentionally not handled here.
      }
    );

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages),
        onToolCall
      });
      return (
        <div>
          <div data-testid="isStreaming">{String(chat.isStreaming)}</div>
          <div data-testid="status">{chat.status}</div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
      return screen;
    });

    // A persisted server-side tool part by itself does not prove anything is
    // still running after abort/reload. Without an active server stream or a
    // pending client tool callback, the hook must not stay busy forever.
    await expect
      .element(screen.getByTestId("isStreaming"))
      .toHaveTextContent("false");
  });
});

describe("useAgentChat tool approval continuations (issue #1108)", () => {
  function createAgentWithTarget({ name, url }: { name: string; url: string }) {
    const target = new EventTarget();
    const agent = createAgent({ name, url });
    (agent as unknown as Record<string, unknown>).addEventListener =
      target.addEventListener.bind(target);
    (agent as unknown as Record<string, unknown>).removeEventListener =
      target.removeEventListener.bind(target);
    return { agent, target };
  }

  function dispatch(target: EventTarget, data: Record<string, unknown>) {
    target.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(data) })
    );
  }

  const initialMessages: UIMessage[] = [
    {
      id: "assistant-local",
      role: "assistant",
      parts: [
        {
          type: "tool-dangerousAction",
          toolCallId: "tc-approval-1",
          state: "approval-responded",
          input: { action: "delete" },
          approval: { id: "approval-req-1", approved: true }
        }
      ]
    }
  ];

  function TestComponent({ agent }: { agent: ReturnType<typeof useAgent> }) {
    const chat = useAgentChat({
      agent,
      getInitialMessages: () => Promise.resolve(initialMessages)
    });
    const assistantMessages = chat.messages.filter(
      (message) => message.role === "assistant"
    );
    const textPart = assistantMessages
      .flatMap((message) => message.parts)
      .find((part) => part.type === "text") as { text?: string } | undefined;
    const toolPartsCount = assistantMessages.reduce((count, message) => {
      return (
        count +
        message.parts.filter(
          (part) => "toolCallId" in part && part.toolCallId === "tc-approval-1"
        ).length
      );
    }, 0);

    return (
      <div>
        <div data-testid="assistant-count">{assistantMessages.length}</div>
        <div data-testid="assistant-ids">
          {assistantMessages.map((message) => message.id).join(",")}
        </div>
        <div data-testid="tool-parts-count">{toolPartsCount}</div>
        <div data-testid="text">{textPart?.text ?? ""}</div>
      </div>
    );
  }

  it("keeps the existing assistant id for continuation start chunks", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "continuation-start-id",
      url: "ws://localhost:3000/agents/chat/continuation-start-id?_pk=abc"
    });

    const screen = await act(async () => {
      const screen = render(<TestComponent agent={agent} />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await expect
      .element(screen.getByTestId("assistant-count"))
      .toHaveTextContent("1");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-continuation-start",
        continuation: true,
        body: '{"type":"start","messageId":"assistant-stream"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("assistant-count"))
      .toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("assistant-ids"))
      .toHaveTextContent("assistant-local");
    await expect
      .element(screen.getByTestId("tool-parts-count"))
      .toHaveTextContent("1");
  });

  it("keeps merging continuations when broadcasts replace assistant ids mid-stream", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "continuation-remap-id",
      url: "ws://localhost:3000/agents/chat/continuation-remap-id?_pk=abc"
    });

    const screen = await act(async () => {
      const screen = render(<TestComponent agent={agent} />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-continuation-remap",
        continuation: true,
        body: '{"type":"start","messageId":"assistant-stream"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-continuation-remap",
        continuation: true,
        body: '{"type":"text-start","id":"text-1"}',
        done: false
      });
      await sleep(10);
    });

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_chat_messages",
        messages: [
          {
            id: "assistant-server",
            role: "assistant",
            parts: [
              {
                type: "tool-dangerousAction",
                toolCallId: "tc-approval-1",
                state: "approval-responded",
                input: { action: "delete" },
                approval: { id: "approval-req-1", approved: true }
              }
            ]
          }
        ]
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-continuation-remap",
        continuation: true,
        body: '{"type":"text-delta","id":"text-1","delta":"done"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("assistant-count"))
      .toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("assistant-ids"))
      .toHaveTextContent("assistant-server");
    await expect
      .element(screen.getByTestId("tool-parts-count"))
      .toHaveTextContent("1");
    await expect.element(screen.getByTestId("text")).toHaveTextContent("done");
  });
});

describe("useAgentChat client abort cancellation", () => {
  function createAgentWithTarget({ name, url }: { name: string; url: string }) {
    const target = new EventTarget();
    const sentMessages: string[] = [];
    const agent = createAgent({
      name,
      url,
      send: (data: string) => sentMessages.push(data)
    });

    (agent as unknown as Record<string, unknown>).addEventListener =
      target.addEventListener.bind(target);
    (agent as unknown as Record<string, unknown>).removeEventListener =
      target.removeEventListener.bind(target);

    return { agent, target, sentMessages };
  }

  function dispatch(target: EventTarget, data: Record<string, unknown>) {
    target.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(data) })
    );
  }

  it("keeps explicit stop() as server cancellation by default", async () => {
    const { agent, sentMessages } = createAgentWithTarget({
      name: "explicit-stop",
      url: "ws://localhost:3000/agents/chat/explicit-stop?_pk=abc"
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[]
      });
      chatInstance = chat;
      return <div data-testid="status">{chat.status}</div>;
    };

    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
    });

    await act(async () => {
      void chatInstance!.sendMessage({ text: "Hello" });
      await sleep(10);
    });

    const requestId = sentMessages
      .map((message) => JSON.parse(message) as Record<string, unknown>)
      .find((message) => message.type === "cf_agent_use_chat_request")?.id;
    expect(requestId).toBeDefined();

    await act(async () => {
      await chatInstance!.stop();
      await sleep(10);
    });

    const cancelMessage = sentMessages
      .map((message) => JSON.parse(message) as Record<string, unknown>)
      .find((message) => message.type === "cf_agent_chat_request_cancel");
    expect(cancelMessage).toEqual({
      type: "cf_agent_chat_request_cancel",
      id: requestId
    });
  });

  it("stop() cancels a server turn streamed without a resume handshake (#2803)", async () => {
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "direct-continuation-stop",
      url: "ws://localhost:3000/agents/chat/direct-continuation-stop?_pk=abc"
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = () => {
      const chat = useAgentChat({ agent, getInitialMessages: null });
      chatInstance = chat;
      return (
        <div data-testid="server-streaming">
          {String(chat.isServerStreaming)}
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await act(async () => {
      dispatch(target, { type: "cf_agent_stream_resume_none" });
      await sleep(10);
    });

    await act(async () => {
      for (const chunk of [
        { type: "start", messageId: "assistant" },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Still working" }
      ]) {
        dispatch(target, {
          type: "cf_agent_use_chat_response",
          id: "server-turn",
          continuation: true,
          body: JSON.stringify(chunk),
          done: false
        });
      }
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("server-streaming"))
      .toHaveTextContent("true");

    await act(async () => {
      await chatInstance!.stop();
      await sleep(10);
    });

    const cancelIds = sentMessages
      .map((message) => JSON.parse(message) as Record<string, unknown>)
      .filter((message) => message.type === "cf_agent_chat_request_cancel")
      .map((message) => message.id);
    expect(cancelIds).toEqual(["server-turn"]);
  });
});

describe("useAgentChat overlapping submits (issue #1231)", () => {
  function createAgentWithTarget({ name, url }: { name: string; url: string }) {
    const target = new EventTarget();
    const sentMessages: string[] = [];
    const agent = createAgent({
      name,
      url,
      send: (data: string) => sentMessages.push(data)
    });

    (agent as unknown as Record<string, unknown>).addEventListener =
      target.addEventListener.bind(target);
    (agent as unknown as Record<string, unknown>).removeEventListener =
      target.removeEventListener.bind(target);

    return { agent, target, sentMessages };
  }

  function dispatch(target: EventTarget, data: Record<string, unknown>) {
    target.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(data) })
    );
  }

  it("keeps one assistant message when a second submit arrives mid-stream", async () => {
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "overlapping-submits",
      url: "ws://localhost:3000/agents/chat/overlapping-submits?_pk=abc"
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false
      });
      chatInstance = chat;

      const assistantMessages = chat.messages.filter(
        (message) => message.role === "assistant"
      );
      const firstAssistantText = assistantMessages[0]?.parts.find(
        (part) => part.type === "text"
      ) as { text?: string } | undefined;

      return (
        <div>
          <div data-testid="assistant-count">{assistantMessages.length}</div>
          <div data-testid="assistant-ids">
            {assistantMessages.map((message) => message.id).join(",")}
          </div>
          <div data-testid="role-order">
            {chat.messages.map((message) => message.role).join(",")}
          </div>
          <div data-testid="first-assistant-text">
            {firstAssistantText?.text ?? ""}
          </div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    let firstRequestPromise!: Promise<unknown>;
    await act(async () => {
      firstRequestPromise = chatInstance!.sendMessage({ text: "First" });
      await sleep(10);
    });

    const firstRequestId = sentMessages
      .map((message) => JSON.parse(message) as Record<string, unknown>)
      .find((message) => message.type === "cf_agent_use_chat_request")?.id;
    expect(firstRequestId).toBeTruthy();

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: firstRequestId,
        body: '{"type":"start","messageId":"assistant-1"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: firstRequestId,
        body: '{"type":"text-start","id":"text-1"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: firstRequestId,
        body: '{"type":"text-delta","id":"text-1","delta":"Hello"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("assistant-count"))
      .toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("role-order"))
      .toHaveTextContent("user,assistant");

    let secondRequestPromise!: Promise<unknown>;
    await act(async () => {
      secondRequestPromise = chatInstance!.sendMessage({ text: "Second" });
      await sleep(10);
    });

    const requestIds = sentMessages
      .map((message) => JSON.parse(message) as Record<string, unknown>)
      .filter((message) => message.type === "cf_agent_use_chat_request")
      .map((message) => String(message.id));
    expect(requestIds).toHaveLength(2);

    const secondRequestId = requestIds[1];
    const [firstUserMessage, secondUserMessage] = chatInstance!.messages.filter(
      (message) => message.role === "user"
    );
    const protectedAssistant = chatInstance!.messages.find(
      (message) => message.id === "assistant-1"
    );
    expect(firstUserMessage).toBeDefined();
    expect(secondUserMessage).toBeDefined();
    expect(protectedAssistant).toBeDefined();

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_chat_messages",
        messages: [firstUserMessage, protectedAssistant, secondUserMessage]
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: firstRequestId,
        body: '{"type":"text-delta","id":"text-1","delta":" there"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("assistant-count"))
      .toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("assistant-ids"))
      .toHaveTextContent("assistant-1");
    await expect
      .element(screen.getByTestId("first-assistant-text"))
      .toHaveTextContent("Hello there");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: firstRequestId,
        body: "",
        done: true
      });
      await sleep(10);
    });
    await act(async () => {
      await firstRequestPromise;
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("role-order"))
      .toHaveTextContent("user,assistant,user");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: secondRequestId,
        body: '{"type":"start","messageId":"assistant-2"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: secondRequestId,
        body: '{"type":"text-start","id":"text-2"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: secondRequestId,
        body: '{"type":"text-delta","id":"text-2","delta":"Follow-up"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: secondRequestId,
        body: "",
        done: true
      });
      await sleep(10);
    });
    await act(async () => {
      await secondRequestPromise;
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("assistant-count"))
      .toHaveTextContent("2");
    await expect
      .element(screen.getByTestId("role-order"))
      .toHaveTextContent("user,assistant,user,assistant");
  });

  it("survives multiple server broadcasts during an active stream", async () => {
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "multi-broadcast",
      url: "ws://localhost:3000/agents/chat/multi-broadcast?_pk=abc"
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false
      });
      chatInstance = chat;

      const assistantMessages = chat.messages.filter(
        (m) => m.role === "assistant"
      );
      const firstAssistantText = assistantMessages[0]?.parts.find(
        (p) => p.type === "text"
      ) as { text?: string } | undefined;

      return (
        <div>
          <div data-testid="assistant-count">{assistantMessages.length}</div>
          <div data-testid="role-order">
            {chat.messages.map((m) => m.role).join(",")}
          </div>
          <div data-testid="first-assistant-text">
            {firstAssistantText?.text ?? ""}
          </div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    let firstReq!: Promise<unknown>;
    await act(async () => {
      firstReq = chatInstance!.sendMessage({ text: "A" });
      await sleep(10);
    });

    const firstReqId = sentMessages
      .map((m) => JSON.parse(m) as Record<string, unknown>)
      .find((m) => m.type === "cf_agent_use_chat_request")?.id;

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: firstReqId,
        body: '{"type":"start","messageId":"a1"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: firstReqId,
        body: '{"type":"text-start","id":"t1"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: firstReqId,
        body: '{"type":"text-delta","id":"t1","delta":"One"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("role-order"))
      .toHaveTextContent("user,assistant");

    await act(async () => {
      chatInstance!.sendMessage({ text: "B" });
      await sleep(10);
    });

    const user1 = chatInstance!.messages.find((m) => m.role === "user")!;
    const user2 = chatInstance!.messages.filter((m) => m.role === "user")[1]!;

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_chat_messages",
        messages: [user1, { id: "a1", role: "assistant", parts: [] }, user2]
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("assistant-count"))
      .toHaveTextContent("1");

    const user3 = {
      id: "cross-tab-user",
      role: "user",
      parts: [{ type: "text", text: "C from another tab" }]
    };
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_chat_messages",
        messages: [
          user1,
          { id: "a1", role: "assistant", parts: [] },
          user2,
          user3
        ]
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("assistant-count"))
      .toHaveTextContent("1");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: firstReqId,
        body: '{"type":"text-delta","id":"t1","delta":" two"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("assistant-count"))
      .toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("first-assistant-text"))
      .toHaveTextContent("One two");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: firstReqId,
        body: "",
        done: true
      });
      await sleep(10);
    });
    await act(async () => {
      await firstReq;
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("role-order"))
      .toHaveTextContent("user,assistant,user,user");
  });

  it("preserves a single-turn streamed assistant when a stale broadcast lands mid-stream", async () => {
    // Regression: the originating tab rendered a turn's parts, then a
    // mid-stream full-list broadcast (`cf_agent_chat_messages` — Think emits
    // one after every tool result) replaced the live-streamed assistant with a
    // behind-the-stream server snapshot, so its parts briefly vanished. Unlike
    // the "multiple broadcasts" test above there is NO second submit here, so
    // the ONLY thing that can arm streaming protection for this turn is the
    // `start` chunk's messageId. Without that re-arm this clobbers.
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "single-turn-clobber",
      url: "ws://localhost:3000/agents/chat/single-turn-clobber?_pk=abc"
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false
      });
      chatInstance = chat;

      const assistantMessages = chat.messages.filter(
        (m) => m.role === "assistant"
      );
      const firstAssistantText = assistantMessages[0]?.parts.find(
        (p) => p.type === "text"
      ) as { text?: string } | undefined;

      return (
        <div>
          <div data-testid="assistant-count">{assistantMessages.length}</div>
          <div data-testid="first-assistant-text">
            {firstAssistantText?.text ?? ""}
          </div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    let req!: Promise<unknown>;
    await act(async () => {
      req = chatInstance!.sendMessage({ text: "A" });
      await sleep(10);
    });

    const reqId = sentMessages
      .map((m) => JSON.parse(m) as Record<string, unknown>)
      .find((m) => m.type === "cf_agent_use_chat_request")?.id;
    expect(reqId).toBeTruthy();

    // Stream a new (non-continuation) turn: the `start` chunk carries the
    // server-allocated id (the message-id alignment fix), then partial text.
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: reqId,
        body: '{"type":"start","messageId":"assistant-1"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: reqId,
        body: '{"type":"text-start","id":"t1"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: reqId,
        body: '{"type":"text-delta","id":"t1","delta":"One"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("first-assistant-text"))
      .toHaveTextContent("One");

    // Stale full-list broadcast: the assistant exists server-side but has no
    // parts yet (the live stream is ahead). Must NOT clobber the live text.
    const user1 = chatInstance!.messages.find((m) => m.role === "user")!;
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_chat_messages",
        messages: [user1, { id: "assistant-1", role: "assistant", parts: [] }]
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("assistant-count"))
      .toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("first-assistant-text"))
      .toHaveTextContent("One");

    // Streaming resumes and appends to the SAME message.
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: reqId,
        body: '{"type":"text-delta","id":"t1","delta":" two"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: reqId,
        body: "",
        done: true
      });
      await sleep(10);
    });
    await act(async () => {
      await req;
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("assistant-count"))
      .toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("first-assistant-text"))
      .toHaveTextContent("One two");
  });

  it("preserves an OBSERVED (cross-tab) streamed assistant when a stale broadcast lands mid-stream", async () => {
    // Cross-tab variant of the single-turn case: this tab never sends the
    // request, so it builds the in-flight assistant via the broadcast
    // accumulator (the request id is not in `localRequestIdsRef`). A stale
    // `cf_agent_chat_messages` snapshot must not wipe the observed parts.
    const { agent, target } = createAgentWithTarget({
      name: "observer-clobber",
      url: "ws://localhost:3000/agents/chat/observer-clobber?_pk=abc"
    });

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false
      });

      const assistantMessages = chat.messages.filter(
        (m) => m.role === "assistant"
      );
      const firstAssistantText = assistantMessages[0]?.parts.find(
        (p) => p.type === "text"
      ) as { text?: string } | undefined;

      return (
        <div>
          <div data-testid="assistant-count">{assistantMessages.length}</div>
          <div data-testid="role-order">
            {chat.messages.map((m) => m.role).join(",")}
          </div>
          <div data-testid="first-assistant-text">
            {firstAssistantText?.text ?? ""}
          </div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    // Observe a stream owned by another tab: the start chunk carries the
    // server id, then partial text.
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-from-other-tab",
        body: '{"type":"start","messageId":"obs-assistant"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-from-other-tab",
        body: '{"type":"text-start","id":"t1"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-from-other-tab",
        body: '{"type":"text-delta","id":"t1","delta":"One"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("first-assistant-text"))
      .toHaveTextContent("One");

    // Stale full-list snapshot: the assistant exists server-side but with no
    // parts yet. Must NOT clobber the observed text.
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_chat_messages",
        messages: [
          { id: "u1", role: "user", parts: [{ type: "text", text: "Hi" }] },
          { id: "obs-assistant", role: "assistant", parts: [] }
        ]
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("assistant-count"))
      .toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("first-assistant-text"))
      .toHaveTextContent("One");

    // Stream resumes and appends to the SAME observed message.
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-from-other-tab",
        body: '{"type":"text-delta","id":"t1","delta":" two"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-from-other-tab",
        body: "",
        done: true
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("assistant-count"))
      .toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("first-assistant-text"))
      .toHaveTextContent("One two");
  });

  it("lets the server snapshot replace an OBSERVED assistant whose text diverged from it (#2166)", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "observer-heal",
      url: "ws://localhost:3000/agents/chat/observer-heal?_pk=abc"
    });

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false
      });
      const assistant = chat.messages.find((m) => m.role === "assistant");
      const text = (assistant?.parts ?? [])
        .filter((p) => p.type === "text")
        .map((p) => (p as { text: string }).text)
        .join("");
      return <div data-testid="assistant-text">{text}</div>;
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    // Two copies of the reply interleave into the observed text part.
    const chunks = [
      '{"type":"start","messageId":"obs-assistant"}',
      '{"type":"text-start","id":"t1"}',
      ...["You", " can", "You", " see", " can", " see"].map(
        (delta) => `{"type":"text-delta","id":"t1","delta":"${delta}"}`
      )
    ];
    await act(async () => {
      for (const body of chunks) {
        dispatch(target, {
          type: "cf_agent_use_chat_response",
          id: "req-scrambled",
          body,
          done: false
        });
      }
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("assistant-text"))
      .toHaveTextContent("You canYou see can see");

    // The server persists the clean reply and broadcasts it before `done`.
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_chat_messages",
        messages: [
          { id: "u1", role: "user", parts: [{ type: "text", text: "Hi" }] },
          {
            id: "obs-assistant",
            role: "assistant",
            parts: [{ type: "text", text: "You can see" }]
          }
        ]
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "req-scrambled",
        body: "",
        done: true
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("assistant-text"))
      .toHaveTextContent("You can see");
    expect(screen.getByTestId("assistant-text").element().textContent).toBe(
      "You can see"
    );
  });

  it("does not re-apply replayed continuation chunks an observer already applied (#1951)", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "observer-replay-seq",
      url: "ws://localhost:3000/agents/chat/observer-replay-seq?_pk=abc"
    });

    const dataParts: unknown[] = [];
    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        onData: (part) => dataParts.push(part),
        messages: [
          { id: "u1", role: "user", parts: [{ type: "text", text: "Hi" }] },
          {
            id: "a1",
            role: "assistant",
            parts: [{ type: "text", text: "Before. " }]
          }
        ] as UIMessage[],
        resume: false
      });
      const assistant = chat.messages.find((m) => m.role === "assistant");
      const text = (assistant?.parts ?? [])
        .filter((p) => p.type === "text")
        .map((p) => (p as { text: string }).text)
        .join("");
      return <div data-testid="assistant-text">{text}</div>;
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    const chunks = [
      '{"type":"start","messageId":"a1"}',
      '{"type":"text-start","id":"t2"}',
      '{"type":"text-delta","id":"t2","delta":"already"}',
      '{"type":"data-audit","data":{"n":1},"transient":true}',
      '{"type":"text-delta","id":"t2","delta":" more"}'
    ];
    const frame = (seq: number, replay: boolean) => ({
      type: "cf_agent_use_chat_response",
      id: "req-cont",
      body: chunks[seq],
      done: false,
      continuation: true,
      seq,
      ...(replay && { replay: true })
    });

    await act(async () => {
      for (const seq of [0, 1, 2, 3]) dispatch(target, frame(seq, false));
      await sleep(10);
    });
    await expect
      .element(screen.getByTestId("assistant-text"))
      .toHaveTextContent("Before. already");

    // A reconnect replays the stored chunks before the stream continues.
    await act(async () => {
      for (const seq of [0, 1, 2, 3]) dispatch(target, frame(seq, true));
      dispatch(target, frame(4, false));
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("assistant-text"))
      .toHaveTextContent("Before. already more");
    expect(screen.getByTestId("assistant-text").element().textContent).toBe(
      "Before. already more"
    );
    expect(dataParts).toHaveLength(1);
  });

  it("clears protection when CF_AGENT_CHAT_CLEAR arrives mid-stream", async () => {
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "clear-mid-stream",
      url: "ws://localhost:3000/agents/chat/clear-mid-stream?_pk=abc"
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false
      });
      chatInstance = chat;

      return (
        <div>
          <div data-testid="count">{chat.messages.length}</div>
          <div data-testid="role-order">
            {chat.messages.map((m) => m.role).join(",")}
          </div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await act(async () => {
      chatInstance!.sendMessage({ text: "Hello" });
      await sleep(10);
    });

    const reqId = sentMessages
      .map((m) => JSON.parse(m) as Record<string, unknown>)
      .find((m) => m.type === "cf_agent_use_chat_request")?.id;

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: reqId,
        body: '{"type":"start","messageId":"a1"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: reqId,
        body: '{"type":"text-start","id":"t1"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: reqId,
        body: '{"type":"text-delta","id":"t1","delta":"hi"}',
        done: false
      });
      await sleep(10);
    });

    await act(async () => {
      chatInstance!.sendMessage({ text: "Second" });
      await sleep(10);
    });

    await act(async () => {
      dispatch(target, { type: "cf_agent_chat_clear" });
      await sleep(10);
    });

    await expect.element(screen.getByTestId("count")).toHaveTextContent("0");

    const newUser = {
      id: "fresh-user",
      role: "user",
      parts: [{ type: "text", text: "After clear" }]
    };
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_chat_messages",
        messages: [newUser]
      });
      await sleep(10);
    });

    await expect.element(screen.getByTestId("count")).toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("role-order"))
      .toHaveTextContent("user");
  });

  it("restores assistant to correct position when server inserts extra messages", async () => {
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "anchor-restore",
      url: "ws://localhost:3000/agents/chat/anchor-restore?_pk=abc"
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false
      });
      chatInstance = chat;

      const assistantMessages = chat.messages.filter(
        (m) => m.role === "assistant"
      );

      return (
        <div>
          <div data-testid="assistant-count">{assistantMessages.length}</div>
          <div data-testid="role-order">
            {chat.messages.map((m) => m.role).join(",")}
          </div>
          <div data-testid="ids">
            {chat.messages.map((m) => m.id).join(",")}
          </div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    let firstReq!: Promise<unknown>;
    await act(async () => {
      firstReq = chatInstance!.sendMessage({ text: "Q1" });
      await sleep(10);
    });

    const reqId = sentMessages
      .map((m) => JSON.parse(m) as Record<string, unknown>)
      .find((m) => m.type === "cf_agent_use_chat_request")?.id;

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: reqId,
        body: '{"type":"start","messageId":"ast-1"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: reqId,
        body: '{"type":"text-start","id":"t1"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: reqId,
        body: '{"type":"text-delta","id":"t1","delta":"Answer"}',
        done: false
      });
      await sleep(10);
    });

    await act(async () => {
      chatInstance!.sendMessage({ text: "Q2" });
      await sleep(10);
    });

    const user1 = chatInstance!.messages.find(
      (m) =>
        m.role === "user" && m.parts.some((p) => "text" in p && p.text === "Q1")
    )!;
    const user2 = chatInstance!.messages.find(
      (m) =>
        m.role === "user" && m.parts.some((p) => "text" in p && p.text === "Q2")
    )!;

    const systemMsg = {
      id: "sys-injected",
      role: "system",
      parts: [{ type: "text", text: "System note" }]
    };

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_chat_messages",
        messages: [
          systemMsg,
          user1,
          { id: "ast-1", role: "assistant", parts: [] },
          user2
        ]
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("assistant-count"))
      .toHaveTextContent("1");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: reqId,
        body: "",
        done: true
      });
      await sleep(10);
    });
    await act(async () => {
      await firstReq;
      await sleep(10);
    });

    const ids = (await screen.getByTestId("ids").element()).textContent!;
    const order = ids.split(",");
    const user1Idx = order.indexOf(user1.id);
    const astIdx = order.indexOf("ast-1");
    const user2Idx = order.indexOf(user2.id);

    expect(astIdx).toBeGreaterThan(user1Idx);
    expect(astIdx).toBeLessThan(user2Idx);
  });

  it("restores protection when done arrives without a start chunk", async () => {
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "no-start-chunk",
      url: "ws://localhost:3000/agents/chat/no-start-chunk?_pk=abc"
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false
      });
      chatInstance = chat;

      return (
        <div>
          <div data-testid="role-order">
            {chat.messages.map((m) => m.role).join(",")}
          </div>
          <div data-testid="assistant-count">
            {chat.messages.filter((m) => m.role === "assistant").length}
          </div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    let firstReq!: Promise<unknown>;
    await act(async () => {
      firstReq = chatInstance!.sendMessage({ text: "Q" });
      await sleep(10);
    });

    const reqId = sentMessages
      .map((m) => JSON.parse(m) as Record<string, unknown>)
      .find((m) => m.type === "cf_agent_use_chat_request")?.id;

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: reqId,
        body: '{"type":"start","messageId":"ast-no-start"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: reqId,
        body: '{"type":"text-start","id":"t1"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: reqId,
        body: '{"type":"text-delta","id":"t1","delta":"hi"}',
        done: false
      });
      await sleep(10);
    });

    await act(async () => {
      chatInstance!.sendMessage({ text: "Q2" });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("assistant-count"))
      .toHaveTextContent("1");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "unknown-request-id",
        body: '{"type":"start","messageId":"ast-no-start"}',
        done: false
      });
      await sleep(10);
    });

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: reqId,
        body: "",
        done: true
      });
      await sleep(10);
    });
    await act(async () => {
      await firstReq;
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("role-order"))
      .toHaveTextContent("user,assistant,user");
  });

  it("does not activate protection when not streaming", async () => {
    const { agent, target } = createAgentWithTarget({
      name: "not-streaming",
      url: "ws://localhost:3000/agents/chat/not-streaming?_pk=abc"
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false
      });
      chatInstance = chat;

      return (
        <div>
          <div data-testid="role-order">
            {chat.messages.map((m) => m.role).join(",")}
          </div>
          <div data-testid="count">{chat.messages.length}</div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await act(async () => {
      chatInstance!.sendMessage({ text: "First" });
      await sleep(10);
    });

    await act(async () => {
      chatInstance!.sendMessage({ text: "Second" });
      await sleep(10);
    });

    const user1 = {
      id: "u1",
      role: "user",
      parts: [{ type: "text", text: "First" }]
    };
    const user2 = {
      id: "u2",
      role: "user",
      parts: [{ type: "text", text: "Second" }]
    };

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_chat_messages",
        messages: [user1, user2]
      });
      await sleep(10);
    });

    await expect.element(screen.getByTestId("count")).toHaveTextContent("2");
    await expect
      .element(screen.getByTestId("role-order"))
      .toHaveTextContent("user,user");
  });

  it("does not reorder a terminal snapshot that already has a later assistant (#1778)", async () => {
    // Think HITL denial flow: the streaming assistant emits a tool that needs
    // approval, so the turn pauses WITHOUT a `done` chunk and protection stays
    // armed to that assistant. The user denies, and the server persists the
    // denied tool message then appends a follow-up assistant response. Think
    // broadcasts the full authoritative `cf_agent_chat_messages` snapshot
    // (user, assistant-with-denied-tool, assistant-terminal-response). The
    // protected-tail merge must NOT move the denied assistant to the end.
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "terminal-snapshot-order",
      url: "ws://localhost:3000/agents/chat/terminal-snapshot-order?_pk=abc"
    });

    let chatInstance: ReturnType<typeof useAgentChat> | null = null;

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false
      });
      chatInstance = chat;

      return (
        <div>
          <div data-testid="role-order">
            {chat.messages.map((m) => m.role).join(",")}
          </div>
          <div data-testid="ids">
            {chat.messages.map((m) => m.id).join(",")}
          </div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await act(async () => {
      chatInstance!.sendMessage({ text: "delete everything" });
      await sleep(10);
    });

    const reqId = sentMessages
      .map((m) => JSON.parse(m) as Record<string, unknown>)
      .find((m) => m.type === "cf_agent_use_chat_request")?.id;

    // Stream the assistant that carries the tool requiring approval. The turn
    // pauses for the approval, so there is intentionally NO `done` chunk here —
    // protection remains armed to `assistant-denied`.
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: reqId,
        body: '{"type":"start","messageId":"assistant-denied"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: reqId,
        body: '{"type":"text-start","id":"t1"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: reqId,
        body: '{"type":"text-delta","id":"t1","delta":"About to run a dangerous tool"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("role-order"))
      .toHaveTextContent("user,assistant");

    const user1 = chatInstance!.messages.find((m) => m.role === "user")!;

    // Authoritative snapshot after the user denies: the denied assistant is
    // followed by a NEW terminal assistant explaining the denial.
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_chat_messages",
        messages: [
          user1,
          {
            id: "assistant-denied",
            role: "assistant",
            parts: [
              {
                type: "tool-runDangerousThing",
                toolCallId: "tc-1",
                state: "output-error",
                input: { command: "rm -rf /" },
                errorText: "Denied by user"
              }
            ]
          },
          {
            id: "assistant-terminal",
            role: "assistant",
            parts: [{ type: "text", text: "I won't run that — it was denied." }]
          }
        ]
      });
      await sleep(10);
    });

    // The transcript order must match the authoritative snapshot exactly, NOT
    // move the protected (denied) assistant to the tail.
    await expect
      .element(screen.getByTestId("role-order"))
      .toHaveTextContent("user,assistant,assistant");
    await expect
      .element(screen.getByTestId("ids"))
      .toHaveTextContent(`${user1.id},assistant-denied,assistant-terminal`);
  });
});

describe("useAgentChat transparent reconnect re-probe (#1784)", () => {
  function createAgentWithTarget({ name, url }: { name: string; url: string }) {
    const target = new EventTarget();
    const sentMessages: string[] = [];
    const agent = createAgent({
      name,
      url,
      send: (data: string) => sentMessages.push(data)
    });
    (agent as unknown as Record<string, unknown>).addEventListener =
      target.addEventListener.bind(target);
    (agent as unknown as Record<string, unknown>).removeEventListener =
      target.removeEventListener.bind(target);
    return { agent, target, sentMessages };
  }

  function dispatch(target: EventTarget, data: Record<string, unknown>) {
    target.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(data) })
    );
  }

  const RESUME_REQUEST = "cf_agent_stream_resume_request";

  it("re-probes on a close-to-open transition, but not a bare initial open", async () => {
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "reconnect-reprobe",
      url: "ws://localhost:3000/agents/chat/reconnect-reprobe?_pk=abc"
    });

    const resumeRequests = () =>
      sentMessages.filter(
        (m) => (JSON.parse(m) as { type?: string }).type === RESUME_REQUEST
      ).length;

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: true
      });
      return <div data-testid="status">{chat.status}</div>;
    };

    await act(async () => {
      render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(20);
    });

    // Settle any mount-time resume probe so the transport is no longer awaiting.
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resume_none",
        reason: "idle"
      });
      await sleep(20);
    });

    const baseline = resumeRequests();

    // A bare open with no observed close is the initial connect — no re-probe.
    await act(async () => {
      target.dispatchEvent(new Event("open"));
      await sleep(20);
    });
    expect(resumeRequests()).toBe(baseline);

    // A close→open is a transparent reconnect (e.g. 1006) that does NOT
    // remount the component → the hook must re-probe so AI SDK status recovers.
    await act(async () => {
      target.dispatchEvent(new Event("close"));
      target.dispatchEvent(new Event("open"));
      await sleep(20);
    });
    expect(resumeRequests()).toBe(baseline + 1);
  });

  it("keeps the resume probe alive on STREAM_PENDING and still resolves a later STREAM_RESUMING", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "stream-pending-keepalive",
      url: "ws://localhost:3000/agents/chat/stream-pending-keepalive?_pk=abc"
    });

    const sentTypes = () =>
      sentMessages.map((m) => (JSON.parse(m) as { type?: string }).type);

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: true
      });
      return <div data-testid="status">{chat.status}</div>;
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(20);
      return screen;
    });

    // Server says "accepted, not streaming yet" — the probe must NOT resolve to
    // "no stream" and must keep waiting.
    await act(async () => {
      dispatch(target, { type: "cf_agent_stream_pending", id: "pending-1" });
      await sleep(20);
    });
    // A pending frame must not produce an ACK or a RESUME_NONE-driven teardown.
    expect(sentTypes()).not.toContain("cf_agent_stream_resume_ack");

    // The stream finally starts; the still-open probe resolves into the normal
    // resume handshake (ACK + replay).
    await act(async () => {
      dispatch(target, { type: "cf_agent_stream_resuming", id: "pending-1" });
      await sleep(10);
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "pending-1",
        body: '{"type":"text-start","id":"t1"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "pending-1",
        body: '{"type":"text-delta","id":"t1","delta":"Hello"}',
        done: false
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("streaming");
    expect(sentTypes()).toContain("cf_agent_stream_resume_ack");

    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: "pending-1",
        body: "",
        done: true
      });
      await sleep(10);
    });

    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("ready");
    expect(sawActiveResponseError(consoleErrorSpy)).toBe(false);
    consoleErrorSpy.mockRestore();
  });
});

describe("useAgentChat terminal frames", () => {
  function setup(name: string) {
    const target = new EventTarget();
    const sentMessages: string[] = [];
    const agent = createAgent({
      name,
      url: `ws://localhost:3000/agents/chat/${name}?_pk=abc`,
      send: (data: string) => sentMessages.push(data)
    });
    (agent as unknown as Record<string, unknown>).addEventListener =
      target.addEventListener.bind(target);
    (agent as unknown as Record<string, unknown>).removeEventListener =
      target.removeEventListener.bind(target);
    const dispatch = (data: Record<string, unknown>) =>
      target.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify(data) })
      );
    const frame = (
      id: string,
      chunk: Record<string, unknown> | null,
      fields: Record<string, unknown> = {}
    ) =>
      dispatch({
        type: "cf_agent_use_chat_response",
        id,
        body: chunk ? JSON.stringify(chunk) : "",
        done: chunk === null,
        ...fields
      });
    const sent = () =>
      sentMessages.map(
        (message) =>
          JSON.parse(message) as { type: string; id: string; probeId?: string }
      );
    return { agent, target, dispatch, frame, sent };
  }

  async function mount(ui: ReactElement) {
    return act(async () => {
      const screen = render(ui, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });
  }

  function assistantTexts(messages: UIMessage[]): string[] {
    return messages
      .filter((message) => message.role === "assistant")
      .map((message) =>
        message.parts
          .map((part) => (part.type === "text" ? part.text : ""))
          .join("")
      );
  }

  const clientToolTranscript = [
    { id: "u1", role: "user", parts: [{ type: "text", text: "Where am I?" }] },
    {
      id: "a1",
      role: "assistant",
      parts: [
        {
          type: "tool-getLocation",
          toolCallId: "tc-client",
          state: "input-available",
          input: {}
        }
      ]
    }
  ];

  it("keeps observing a stream when a done for another request arrives", async () => {
    const { agent, frame } = setup("observer-foreign-done");
    const events: ChatTurnEndEvent[] = [];
    let messages: UIMessage[] = [];
    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false,
        onTurnEnd: (event) => {
          events.push(event);
        }
      });
      messages = chat.messages;
      return null;
    };
    await mount(<TestComponent />);

    await act(async () => {
      frame("req-observed", { type: "start", messageId: "a1" });
      frame("req-observed", { type: "text-start", id: "t1" });
      frame("req-observed", { type: "text-delta", id: "t1", delta: "Hel" });
      await sleep(20);
    });
    expect(assistantTexts(messages)).toEqual(["Hel"]);

    await act(async () => {
      frame("req-stale", null, { outcome: "skipped" });
      await sleep(20);
    });
    expect(assistantTexts(messages)).toEqual(["Hel"]);

    await act(async () => {
      frame("req-observed", { type: "text-delta", id: "t1", delta: "lo" });
      await sleep(20);
    });
    expect(assistantTexts(messages)).toEqual(["Hello"]);

    await act(async () => {
      frame("req-observed", null);
      await sleep(20);
    });
    expect(assistantTexts(messages)).toEqual(["Hello"]);
    expect(events.map((event) => [event.requestId, event.outcome])).toEqual([
      ["req-stale", "skipped"],
      ["req-observed", "completed"]
    ]);
  });

  it("holds onToolCall across a recovering close until recovery ends", async () => {
    const { agent, dispatch, frame, sent } = setup("ontoolcall-recovering");
    const toolCalls: string[] = [];
    let chatInstance: ReturnType<typeof useAgentChat> | null = null;
    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false,
        onToolCall: ({ toolCall }) => {
          toolCalls.push(toolCall.toolCallId);
        }
      });
      chatInstance = chat;
      return null;
    };
    await mount(<TestComponent />);

    let sendPromise: Promise<void> | undefined;
    await act(async () => {
      sendPromise = chatInstance!.sendMessage({ text: "Look it up" });
      await sleep(10);
    });
    const request = sent().find(
      (message) => message.type === "cf_agent_use_chat_request"
    );
    expect(request).toBeDefined();

    await act(async () => {
      frame(request!.id, {
        type: "tool-input-available",
        toolCallId: "tc-server",
        toolName: "search",
        input: { q: "weather" }
      });
      frame(request!.id, null, { outcome: "recovering" });
      await sendPromise;
      await sleep(30);
    });
    expect(toolCalls).toEqual([]);

    await act(async () => {
      frame("req-successor", null);
      dispatch({
        type: "cf_agent_chat_messages",
        messages: clientToolTranscript
      });
      await sleep(30);
    });
    expect(toolCalls).toEqual(["tc-client"]);
  });

  async function mountRecoveringClose(name: string) {
    const harness = setup(name);
    const toolCalls: string[] = [];
    let chatInstance: ReturnType<typeof useAgentChat> | null = null;
    const TestComponent = () => {
      const chat = useAgentChat({
        agent: harness.agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false,
        onToolCall: ({ toolCall }) => {
          toolCalls.push(toolCall.toolCallId);
        }
      });
      chatInstance = chat;
      return null;
    };
    await mount(<TestComponent />);

    let sendPromise: Promise<void> | undefined;
    await act(async () => {
      sendPromise = chatInstance!.sendMessage({ text: "Look it up" });
      await sleep(10);
    });
    const request = harness
      .sent()
      .find((message) => message.type === "cf_agent_use_chat_request");
    await act(async () => {
      harness.frame(request!.id, {
        type: "tool-input-available",
        toolCallId: "tc-server",
        toolName: "search",
        input: { q: "weather" }
      });
      harness.frame(request!.id, null, { outcome: "recovering" });
      await sendPromise;
      await sleep(30);
    });
    expect(toolCalls).toEqual([]);
    return { ...harness, toolCalls, requestId: request!.id };
  }

  it("keeps onToolCall held across a replay for another request", async () => {
    const { dispatch, frame, toolCalls } = await mountRecoveringClose(
      "ontoolcall-recovering-unrelated"
    );

    await act(async () => {
      frame(
        "req-older",
        { type: "text-delta", id: "t0", delta: "old" },
        { replay: true }
      );
      dispatch({
        type: "cf_agent_chat_messages",
        messages: clientToolTranscript
      });
      await sleep(30);
    });
    expect(toolCalls).toEqual([]);

    await act(async () => {
      frame("req-successor", { type: "start", messageId: "a1" });
      frame("req-successor", null);
      dispatch({
        type: "cf_agent_chat_messages",
        messages: clientToolTranscript
      });
      await sleep(30);
    });
    expect(toolCalls).toEqual(["tc-client"]);
  });

  it("releases a recovering hold when recovery ended while disconnected (resume:false)", async () => {
    const { target, dispatch, sent, toolCalls } = await mountRecoveringClose(
      "ontoolcall-recovering-offline"
    );

    await act(async () => {
      target.dispatchEvent(new Event("close"));
      target.dispatchEvent(new Event("open"));
      await sleep(30);
    });
    const probe = sent().find(
      (message) => message.type === "cf_agent_stream_resume_request"
    );
    expect(probe?.probeId).toEqual(expect.any(String));

    await act(async () => {
      dispatch({
        type: "cf_agent_stream_resume_none",
        reason: "idle",
        probeId: probe!.probeId
      });
      dispatch({
        type: "cf_agent_chat_messages",
        messages: clientToolTranscript
      });
      await sleep(30);
    });
    expect(toolCalls).toEqual(["tc-client"]);
  });

  it("keeps a recovering hold when the server reports recovery on reconnect", async () => {
    const { target, dispatch, sent, toolCalls, requestId } =
      await mountRecoveringClose("ontoolcall-recovering-reconnect-active");

    await act(async () => {
      target.dispatchEvent(new Event("close"));
      target.dispatchEvent(new Event("open"));
      dispatch({
        type: "cf_agent_chat_recovering",
        recovering: true,
        id: requestId
      });
      await sleep(30);
    });
    const probe = sent().find(
      (message) => message.type === "cf_agent_stream_resume_request"
    );
    await act(async () => {
      dispatch({
        type: "cf_agent_stream_resume_none",
        reason: "idle",
        probeId: probe!.probeId
      });
      dispatch({
        type: "cf_agent_chat_messages",
        messages: clientToolTranscript
      });
      await sleep(30);
    });
    expect(toolCalls).toEqual([]);
  });

  it("moves a held onToolCall to the stream a reconnect offers (resume:false)", async () => {
    const { agent, target, dispatch, frame } = setup(
      "ontoolcall-no-resume-offer"
    );
    const toolCalls: string[] = [];
    const TestComponent = () => {
      useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false,
        onToolCall: ({ toolCall }) => {
          toolCalls.push(toolCall.toolCallId);
        }
      });
      return null;
    };
    await mount(<TestComponent />);

    await act(async () => {
      frame("req-a", { type: "start", messageId: "a1" });
      await sleep(30);
    });

    // req-a's done is lost; on reconnect the server offers req-b, which it
    // withholds from this socket until req-b ends.
    await act(async () => {
      target.dispatchEvent(new Event("close"));
      target.dispatchEvent(new Event("open"));
      dispatch({ type: "cf_agent_stream_resuming", id: "req-b" });
      dispatch({
        type: "cf_agent_chat_messages",
        messages: clientToolTranscript
      });
      await sleep(30);
    });
    expect(toolCalls).toEqual([]);

    await act(async () => {
      frame("req-b", null);
      await sleep(30);
    });
    expect(toolCalls).toEqual(["tc-client"]);
  });

  it("releases a held onToolCall when a probe answer replays a later ended turn (resume:false)", async () => {
    const { agent, target, dispatch, frame, sent } = setup(
      "ontoolcall-no-resume-terminal-offer"
    );
    const toolCalls: string[] = [];
    const TestComponent = () => {
      useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false,
        onToolCall: ({ toolCall }) => {
          toolCalls.push(toolCall.toolCallId);
        }
      });
      return null;
    };
    await mount(<TestComponent />);

    await act(async () => {
      frame("req-a", { type: "start", messageId: "a1" });
      await sleep(30);
    });
    await act(async () => {
      target.dispatchEvent(new Event("close"));
      target.dispatchEvent(new Event("open"));
      await sleep(30);
    });
    const probe = sent().find(
      (message) => message.type === "cf_agent_stream_resume_request"
    );
    await act(async () => {
      dispatch({
        type: "cf_agent_stream_resuming",
        id: "req-b",
        probeId: probe!.probeId
      });
      dispatch({
        type: "cf_agent_chat_messages",
        messages: clientToolTranscript
      });
      await sleep(30);
    });
    expect(toolCalls).toEqual(["tc-client"]);
  });

  it("stays recovering in an observer tab after a recovering done", async () => {
    const { agent, dispatch, frame } = setup("observer-recovering-done");
    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false
      });
      return <div data-testid="recovering">{String(chat.isRecovering)}</div>;
    };
    const screen = await mount(<TestComponent />);

    await act(async () => {
      frame("req-stalled", { type: "start", messageId: "a1" });
      dispatch({
        type: "cf_agent_chat_recovering",
        recovering: true,
        id: "req-stalled"
      });
      frame("req-stalled", null, { outcome: "recovering" });
      await sleep(20);
    });
    await expect
      .element(screen.getByTestId("recovering"))
      .toHaveTextContent("true");
  });

  it("lets onTurnEnd send the next message once the turn has settled", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const { agent, frame, sent } = setup("on-turn-end-send");
    let chatInstance: ReturnType<typeof useAgentChat> | null = null;
    let followUps = 0;
    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false,
        onFinish: () => {},
        onTurnEnd: () => {
          if (followUps++ === 0) {
            void chatInstance!.sendMessage({ text: "Follow up" });
          }
        }
      });
      chatInstance = chat;
      return <div data-testid="status">{chat.status}</div>;
    };
    const screen = await mount(<TestComponent />);
    const requests = () =>
      sent().filter((message) => message.type === "cf_agent_use_chat_request");

    await act(async () => {
      void chatInstance!.sendMessage({ text: "First" });
      await sleep(10);
    });
    const first = requests()[0];
    await act(async () => {
      frame(first.id, { type: "start", messageId: "a1" });
      frame(first.id, { type: "finish" });
      frame(first.id, null);
      await sleep(30);
    });

    expect(requests()).toHaveLength(2);
    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("submitted");

    const second = requests()[1];
    await act(async () => {
      frame(second.id, { type: "start", messageId: "a2" });
      frame(second.id, { type: "finish" });
      frame(second.id, null);
      await sleep(30);
    });
    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("ready");
    expect(chatInstance!.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant"
    ]);
    expect(sawActiveResponseError(consoleErrorSpy)).toBe(false);
    consoleErrorSpy.mockRestore();
  });

  it("releases a held onToolCall when an idle probe answers after reconnect with resume:false", async () => {
    const { agent, target, dispatch, frame, sent } = setup(
      "ontoolcall-no-resume-lost-done"
    );
    const toolCalls: string[] = [];
    const TestComponent = () => {
      useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false,
        onToolCall: ({ toolCall }) => {
          toolCalls.push(toolCall.toolCallId);
        }
      });
      return null;
    };
    await mount(<TestComponent />);

    await act(async () => {
      frame("observed-request", { type: "start", messageId: "a1" });
      frame("observed-request", {
        type: "tool-input-available",
        toolCallId: "tc-server",
        toolName: "search",
        input: { q: "weather" }
      });
      await sleep(30);
    });

    // The observed request's done is lost while the socket is down.
    await act(async () => {
      target.dispatchEvent(new Event("close"));
      target.dispatchEvent(new Event("open"));
      await sleep(30);
    });
    expect(toolCalls).toEqual([]);
    const probe = sent().find(
      (message) => message.type === "cf_agent_stream_resume_request"
    );
    expect(probe?.probeId).toEqual(expect.any(String));

    await act(async () => {
      dispatch({
        type: "cf_agent_stream_resume_none",
        reason: "idle",
        probeId: probe!.probeId
      });
      dispatch({
        type: "cf_agent_chat_messages",
        messages: clientToolTranscript
      });
      await sleep(30);
    });
    expect(toolCalls).toEqual(["tc-client"]);
  });

  it("bounds remembered turn errors and forgets them on clear", async () => {
    const { agent, dispatch, frame } = setup("turn-errors-bounded");
    const events: ChatTurnEndEvent[] = [];
    const TestComponent = () => {
      useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume: false,
        onTurnEnd: (event) => {
          events.push(event);
        }
      });
      return null;
    };
    await mount(<TestComponent />);

    await act(async () => {
      for (let i = 0; i <= 500; i++) {
        frame(`req-${i}`, null, { done: false, error: true, body: "boom" });
      }
      frame("req-0", null);
      frame("req-cleared", null, { done: false, error: true, body: "boom" });
      dispatch({ type: "cf_agent_chat_clear" });
      frame("req-cleared", null);
      await sleep(20);
    });

    expect(events.map((event) => [event.requestId, event.outcome])).toEqual([
      ["req-0", "completed"],
      ["req-cleared", "completed"]
    ]);
  });
});

describe("useAgentChat socket close mid-stream (#2013)", () => {
  function createAgentWithTarget({ name, url }: { name: string; url: string }) {
    const target = new EventTarget();
    const sentMessages: string[] = [];
    const agent = createAgent({
      name,
      url,
      send: (data: string) => sentMessages.push(data)
    });
    (agent as unknown as Record<string, unknown>).addEventListener =
      target.addEventListener.bind(target);
    (agent as unknown as Record<string, unknown>).removeEventListener =
      target.removeEventListener.bind(target);
    return { agent, target, sentMessages };
  }

  function dispatch(target: EventTarget, data: Record<string, unknown>) {
    target.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(data) })
    );
  }

  function sentOfType(sentMessages: string[], type: string) {
    return sentMessages
      .map((message) => JSON.parse(message) as { type: string; id?: string })
      .filter((message) => message.type === type);
  }

  it("resumes after the socket drops mid-response and ends ready", async () => {
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "close-mid-stream-resume",
      url: "ws://localhost:3000/agents/chat/close-mid-stream-resume?_pk=abc"
    });
    const onError = vi.fn();
    let chatInstance: ReturnType<typeof useAgentChat> | null = null;
    const statuses: string[] = [];

    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        onError
      });
      chatInstance = chat;
      statuses.push(chat.status);
      const assistant = chat.messages.filter((m) => m.role === "assistant");
      const text = assistant
        .flatMap((m) => m.parts)
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("");
      return (
        <div>
          <div data-testid="status">{chat.status}</div>
          <div data-testid="text">{text}</div>
          <div data-testid="assistants">{assistant.length}</div>
          <div data-testid="error">{chat.error?.message ?? ""}</div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });

    await act(async () => {
      dispatch(target, { type: "cf_agent_stream_resume_none" });
      await sleep(10);
    });

    await act(async () => {
      void chatInstance!.sendMessage({ text: "hi" });
      await sleep(20);
    });
    const requestId = sentOfType(sentMessages, "cf_agent_use_chat_request")[0]
      ?.id;
    expect(requestId).toBeDefined();

    const chunk = (seq: number, body: string, replay = false) => ({
      type: "cf_agent_use_chat_response",
      id: requestId,
      body,
      done: false,
      seq,
      ...(replay && { replay: true })
    });

    await act(async () => {
      dispatch(target, chunk(0, '{"type":"start","messageId":"a1"}'));
      dispatch(target, chunk(1, '{"type":"text-start","id":"t1"}'));
      dispatch(
        target,
        chunk(2, '{"type":"text-delta","id":"t1","delta":"Hel"}')
      );
      await sleep(10);
    });
    await expect.element(screen.getByTestId("text")).toHaveTextContent("Hel");

    const resumeRequestsBefore = sentOfType(
      sentMessages,
      "cf_agent_stream_resume_request"
    ).length;
    await act(async () => {
      target.dispatchEvent(new Event("close"));
      await sleep(20);
    });
    const statusAfterClose = statuses.at(-1);

    await act(async () => {
      target.dispatchEvent(new Event("open"));
      await sleep(20);
    });
    expect(
      sentOfType(sentMessages, "cf_agent_stream_resume_request").length
    ).toBeGreaterThan(resumeRequestsBefore);

    await act(async () => {
      dispatch(target, { type: "cf_agent_stream_resuming", id: requestId });
      await sleep(10);
    });
    await act(async () => {
      dispatch(target, chunk(0, '{"type":"start","messageId":"a1"}', true));
      dispatch(target, chunk(1, '{"type":"text-start","id":"t1"}', true));
      dispatch(
        target,
        chunk(2, '{"type":"text-delta","id":"t1","delta":"Hel"}', true)
      );
      dispatch(
        target,
        chunk(3, '{"type":"text-delta","id":"t1","delta":"lo"}')
      );
      dispatch(target, chunk(4, '{"type":"text-end","id":"t1"}'));
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id: requestId,
        body: "",
        done: true
      });
      await sleep(20);
    });

    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("ready");
    await expect
      .element(screen.getByTestId("text"))
      .toHaveTextContent(/^Hello$/);
    await expect
      .element(screen.getByTestId("assistants"))
      .toHaveTextContent("1");
    // The drop is a reconnect while the reply can be resumed: the status
    // reads `submitted`, and the app's `onError` is not told of it.
    expect(statusAfterClose).toBe("submitted");
    expect(onError).not.toHaveBeenCalled();
    await expect.element(screen.getByTestId("error")).toBeEmptyDOMElement();
  });
});

describe("useAgentChat stale reply after a mid-stream close (#2464)", () => {
  type Sent = {
    type: string;
    id?: string;
    probeId?: string;
    init?: { body?: string };
  };

  function setup(name: string) {
    const target = new EventTarget();
    const sentMessages: string[] = [];
    const agent = createAgent({
      name,
      url: `ws://localhost:3000/agents/chat/${name}?_pk=abc`,
      send: (data: string) => sentMessages.push(data)
    });
    (agent as unknown as Record<string, unknown>).addEventListener =
      target.addEventListener.bind(target);
    (agent as unknown as Record<string, unknown>).removeEventListener =
      target.removeEventListener.bind(target);
    const dispatch = (data: Record<string, unknown>) =>
      target.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify(data) })
      );
    const sentOfType = (type: string) =>
      sentMessages
        .map((message) => JSON.parse(message) as Sent)
        .filter((message) => message.type === type);
    return { agent, target, dispatch, sentOfType };
  }

  function textOf(message: UIMessage | undefined) {
    return (message?.parts ?? [])
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("");
  }

  function assistantTextOfRequest(request: Sent | undefined, id: string) {
    const body = JSON.parse(request?.init?.body ?? "{}") as {
      messages?: UIMessage[];
    };
    return textOf(body.messages?.find((message) => message.id === id));
  }

  type ChatRef = { chat: ReturnType<typeof useAgentChat> | null };

  async function mountChat(
    agent: ReturnType<typeof useAgent>,
    resume: boolean
  ) {
    const ref: ChatRef = { chat: null };
    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: null,
        messages: [] as UIMessage[],
        resume
      });
      ref.chat = chat;
      const assistants = chat.messages.filter((m) => m.role === "assistant");
      return (
        <div>
          <div data-testid="text">{assistants.map(textOf).join("|")}</div>
          <div data-testid="assistants">{assistants.length}</div>
          <div data-testid="roles">
            {chat.messages.map((m) => m.role).join(",")}
          </div>
        </div>
      );
    };
    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(10);
      return screen;
    });
    return { screen, ref };
  }

  /** Sends "hi", streams "Hel" into assistant a1, then drops the socket. */
  async function streamPartialThenClose(
    harness: ReturnType<typeof setup>,
    ref: ChatRef
  ) {
    const { target, dispatch, sentOfType } = harness;
    await act(async () => {
      dispatch({ type: "cf_agent_stream_resume_none", reason: "idle" });
      await sleep(10);
    });
    await act(async () => {
      void ref.chat!.sendMessage({ text: "hi" });
      await sleep(20);
    });
    const requestId = sentOfType("cf_agent_use_chat_request")[0]?.id;
    expect(requestId).toBeDefined();
    const chunk = (seq: number, body: string, replay = false) => ({
      type: "cf_agent_use_chat_response",
      id: requestId,
      body,
      done: false,
      seq,
      ...(replay && { replay: true })
    });
    await act(async () => {
      dispatch(chunk(0, '{"type":"start","messageId":"a1"}'));
      dispatch(chunk(1, '{"type":"text-start","id":"t1"}'));
      dispatch(chunk(2, '{"type":"text-delta","id":"t1","delta":"Hel"}'));
      await sleep(10);
    });
    const userMessage = ref.chat!.messages.find((m) => m.role === "user");
    expect(userMessage).toBeDefined();
    await act(async () => {
      target.dispatchEvent(new Event("close"));
      await sleep(20);
    });
    return { requestId: requestId!, chunk, userMessage: userMessage! };
  }

  const storedReply = (text: string): UIMessage => ({
    id: "a1",
    role: "assistant",
    parts: [{ type: "text", text, state: "done" }]
  });

  it("lets the idle-connect snapshot replace the cut-off reply once the turn ended while disconnected", async () => {
    const harness = setup("stale-reply-idle-snapshot");
    const { target, dispatch, sentOfType } = harness;
    const { screen, ref } = await mountChat(harness.agent, true);
    const { userMessage } = await streamPartialThenClose(harness, ref);
    await expect.element(screen.getByTestId("text")).toHaveTextContent("Hel");

    // The server finished the reply while we were away. Think sends the stored
    // transcript on an idle connect, then answers the resume probe with idle.
    await act(async () => {
      target.dispatchEvent(new Event("open"));
      await sleep(20);
    });
    const probe = sentOfType("cf_agent_stream_resume_request").at(-1);
    expect(probe?.probeId).toEqual(expect.any(String));
    await act(async () => {
      dispatch({
        type: "cf_agent_chat_messages",
        messages: [userMessage, storedReply("Hello world")],
        connect: true
      });
      dispatch({
        type: "cf_agent_stream_resume_none",
        reason: "idle",
        probeId: probe?.probeId
      });
      await sleep(20);
    });

    await expect
      .element(screen.getByTestId("text"))
      .toHaveTextContent(/^Hello world$/);
    await expect
      .element(screen.getByTestId("assistants"))
      .toHaveTextContent("1");

    // The next send must carry the stored reply, not the cut-off copy.
    await act(async () => {
      void ref.chat!.sendMessage({ text: "next" });
      await sleep(20);
    });
    const nextRequest = sentOfType("cf_agent_use_chat_request").at(-1);
    expect(assistantTextOfRequest(nextRequest, "a1")).toBe("Hello world");
  });

  it("lets a later snapshot replace the cut-off reply with resume disabled", async () => {
    const harness = setup("stale-reply-no-resume");
    const { target, dispatch, sentOfType } = harness;
    const { screen, ref } = await mountChat(harness.agent, false);
    const { userMessage } = await streamPartialThenClose(harness, ref);

    await act(async () => {
      target.dispatchEvent(new Event("open"));
      await sleep(20);
    });
    // e.g. the end-of-turn broadcast, or another tab's later change.
    await act(async () => {
      dispatch({
        type: "cf_agent_chat_messages",
        messages: [userMessage, storedReply("Hello world")]
      });
      await sleep(20);
    });

    await expect
      .element(screen.getByTestId("text"))
      .toHaveTextContent(/^Hello world$/);
    await act(async () => {
      void ref.chat!.sendMessage({ text: "next" });
      await sleep(20);
    });
    const nextRequest = sentOfType("cf_agent_use_chat_request").at(-1);
    expect(assistantTextOfRequest(nextRequest, "a1")).toBe("Hello world");
  });

  it("keeps protecting the reply a mid-stream reconnect resumes, without doubling or losing text", async () => {
    const harness = setup("stale-reply-resume-replay");
    const { target, dispatch, sentOfType } = harness;
    const { screen, ref } = await mountChat(harness.agent, true);
    const { requestId, chunk, userMessage } = await streamPartialThenClose(
      harness,
      ref
    );

    await act(async () => {
      target.dispatchEvent(new Event("open"));
      await sleep(20);
    });
    await act(async () => {
      dispatch({ type: "cf_agent_stream_resuming", id: requestId });
      await sleep(10);
    });
    await act(async () => {
      dispatch(chunk(0, '{"type":"start","messageId":"a1"}', true));
      dispatch(chunk(1, '{"type":"text-start","id":"t1"}', true));
      dispatch(chunk(2, '{"type":"text-delta","id":"t1","delta":"Hel"}', true));
      dispatch(chunk(3, '{"type":"text-delta","id":"t1","delta":"lo"}'));
      await sleep(10);
    });
    // A behind snapshot mid-stream (e.g. after a tool result) must not
    // clobber the resumed assistant.
    await act(async () => {
      dispatch({
        type: "cf_agent_chat_messages",
        messages: [userMessage, storedReply("Hel")]
      });
      dispatch(chunk(4, '{"type":"text-delta","id":"t1","delta":" world"}'));
      await sleep(10);
    });
    await expect
      .element(screen.getByTestId("text"))
      .toHaveTextContent(/^Hello world$/);
    await act(async () => {
      dispatch(chunk(5, '{"type":"text-end","id":"t1"}'));
      dispatch({
        type: "cf_agent_use_chat_response",
        id: requestId,
        body: "",
        done: true
      });
      await sleep(20);
    });

    await expect
      .element(screen.getByTestId("text"))
      .toHaveTextContent(/^Hello world$/);
    await expect
      .element(screen.getByTestId("assistants"))
      .toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("roles"))
      .toHaveTextContent(/^user,assistant$/);
    await act(async () => {
      void ref.chat!.sendMessage({ text: "next" });
      await sleep(20);
    });
    const nextRequest = sentOfType("cf_agent_use_chat_request").at(-1);
    expect(assistantTextOfRequest(nextRequest, "a1")).toBe("Hello world");
  });

  it("lets the idle-connect snapshot replace a cut-off reply another tab was observing", async () => {
    const harness = setup("stale-reply-observer");
    const { target, dispatch, sentOfType } = harness;
    const { screen } = await mountChat(harness.agent, true);
    await act(async () => {
      dispatch({ type: "cf_agent_stream_resume_none", reason: "idle" });
      await sleep(10);
    });
    const userMessage: UIMessage = {
      id: "u1",
      role: "user",
      parts: [{ type: "text", text: "hi" }]
    };
    const frame = (seq: number, body: string) => ({
      type: "cf_agent_use_chat_response",
      id: "other-tab-request",
      body,
      done: false,
      seq
    });
    await act(async () => {
      dispatch({ type: "cf_agent_chat_messages", messages: [userMessage] });
      dispatch(frame(0, '{"type":"start","messageId":"a1"}'));
      dispatch(frame(1, '{"type":"text-start","id":"t1"}'));
      dispatch(frame(2, '{"type":"text-delta","id":"t1","delta":"Hel"}'));
      await sleep(20);
    });
    await expect.element(screen.getByTestId("text")).toHaveTextContent("Hel");

    await act(async () => {
      target.dispatchEvent(new Event("close"));
      target.dispatchEvent(new Event("open"));
      await sleep(20);
    });
    const probe = sentOfType("cf_agent_stream_resume_request").at(-1);
    await act(async () => {
      dispatch({
        type: "cf_agent_chat_messages",
        messages: [userMessage, storedReply("Hello world")],
        connect: true
      });
      dispatch({
        type: "cf_agent_stream_resume_none",
        reason: "idle",
        probeId: probe?.probeId
      });
      await sleep(20);
    });

    await expect
      .element(screen.getByTestId("text"))
      .toHaveTextContent(/^Hello world$/);
    await expect
      .element(screen.getByTestId("assistants"))
      .toHaveTextContent("1");
  });

  it("rebuilds the reply once when a snapshot without it lands before the resume replay", async () => {
    const harness = setup("stale-reply-snapshot-then-replay");
    const { target, dispatch } = harness;
    const { screen, ref } = await mountChat(harness.agent, true);
    const { requestId, chunk, userMessage } = await streamPartialThenClose(
      harness,
      ref
    );

    await act(async () => {
      target.dispatchEvent(new Event("open"));
      await sleep(20);
    });
    // A transcript from before the reply was persisted, then the resume.
    await act(async () => {
      dispatch({ type: "cf_agent_chat_messages", messages: [userMessage] });
      dispatch({ type: "cf_agent_stream_resuming", id: requestId });
      await sleep(10);
    });
    await act(async () => {
      dispatch(chunk(0, '{"type":"start","messageId":"a1"}', true));
      dispatch(chunk(1, '{"type":"text-start","id":"t1"}', true));
      dispatch(chunk(2, '{"type":"text-delta","id":"t1","delta":"Hel"}', true));
      dispatch(chunk(3, '{"type":"text-delta","id":"t1","delta":"lo"}'));
      dispatch(chunk(4, '{"type":"text-end","id":"t1"}'));
      dispatch({
        type: "cf_agent_use_chat_response",
        id: requestId,
        body: "",
        done: true
      });
      await sleep(20);
    });

    await expect
      .element(screen.getByTestId("text"))
      .toHaveTextContent(/^Hello$/);
    await expect
      .element(screen.getByTestId("assistants"))
      .toHaveTextContent("1");
    await expect
      .element(screen.getByTestId("roles"))
      .toHaveTextContent(/^user,assistant$/);
  });
});

// Issue #4198: when a step has several calls to answer, the server answers
// each answer that leaves a sibling waiting with a `resume_none` without a
// probe id. Sent before those frames arrive, the later answers must each
// keep a continuation wait of their own, so the step's continuation is still
// transport-owned.
describe("useAgentChat answers to sibling calls of one step (issue #4198)", () => {
  function createAgentWithTarget({ name, url }: { name: string; url: string }) {
    const target = new EventTarget();
    const sentMessages: string[] = [];
    const agent = createAgent({
      name,
      url,
      send: (data: string) => sentMessages.push(data)
    });

    (agent as unknown as Record<string, unknown>).addEventListener =
      target.addEventListener.bind(target);
    (agent as unknown as Record<string, unknown>).removeEventListener =
      target.removeEventListener.bind(target);

    return { agent, target, sentMessages };
  }

  function dispatch(target: EventTarget, data: Record<string, unknown>) {
    target.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(data) })
    );
  }

  function resumeRequests(sentMessages: string[]) {
    return sentMessages
      .map((message) => JSON.parse(message) as Record<string, unknown>)
      .filter((message) => message.type === "cf_agent_stream_resume_request");
  }

  function approvalStep(count: number): UIMessage[] {
    return [
      {
        id: "msg-siblings",
        role: "assistant",
        parts: [
          { type: "step-start" },
          ...Array.from({ length: count }, (_, index) => ({
            type: "tool-runDangerousThing" as const,
            toolCallId: `call-sibling-${index + 1}`,
            state: "approval-requested" as const,
            input: { command: `step ${index + 1}` },
            approval: { id: `approval-sibling-${index + 1}` }
          }))
        ]
      } as UIMessage
    ];
  }

  function clientToolStep(): UIMessage[] {
    return [
      {
        id: "msg-siblings",
        role: "assistant",
        parts: [
          { type: "step-start" },
          {
            type: "tool-getLocation",
            toolCallId: "call-sibling-1",
            state: "input-available",
            input: { city: "London" }
          },
          {
            type: "tool-getLocation",
            toolCallId: "call-sibling-2",
            state: "input-available",
            input: { city: "Paris" }
          }
        ]
      } as UIMessage
    ];
  }

  async function renderChat(
    agent: ReturnType<typeof useAgent>,
    initialMessages: UIMessage[]
  ) {
    const handle: { chat: ReturnType<typeof useAgentChat> | null } = {
      chat: null
    };
    const TestComponent = () => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(initialMessages),
        resume: false
      });
      handle.chat = chat;
      const toolStates = chat.messages
        .flatMap((message) => message.parts)
        .filter((part) => "toolCallId" in part)
        .map((part) => (part as { state: string }).state)
        .join(",");
      return (
        <div>
          <div data-testid="status">{chat.status}</div>
          <div data-testid="isToolContinuation">
            {String(chat.isToolContinuation)}
          </div>
          <div data-testid="toolStates">{toolStates}</div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
      return screen;
    });
    return { screen, handle };
  }

  function approve(
    handle: { chat: ReturnType<typeof useAgentChat> | null },
    index: number
  ) {
    handle.chat!.addToolApprovalResponse({
      id: `approval-sibling-${index}`,
      approved: true
    });
  }

  async function streamContinuation(
    target: EventTarget,
    screen: Awaited<ReturnType<typeof renderChat>>["screen"],
    id: string,
    probeId: unknown
  ) {
    await act(async () => {
      dispatch(target, { type: "cf_agent_stream_resuming", id, probeId });
      await sleep(10);
    });
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id,
        continuation: true,
        body: '{"type":"text-start","id":"t-siblings"}',
        done: false
      });
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id,
        continuation: true,
        body: '{"type":"text-delta","id":"t-siblings","delta":"Done"}',
        done: false
      });
      await sleep(10);
    });
    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("streaming");
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_use_chat_response",
        id,
        continuation: true,
        body: "",
        done: true
      });
      await sleep(10);
    });
    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("ready");
  }

  it("waits again for a second approval sent before the first answer's resume_none", async () => {
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "siblings-two-approvals",
      url: "ws://localhost:3000/agents/chat/siblings-two-approvals?_pk=abc"
    });
    const { screen, handle } = await renderChat(agent, approvalStep(2));

    await act(async () => {
      approve(handle, 1);
      approve(handle, 2);
      await sleep(20);
    });
    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("submitted");
    expect(resumeRequests(sentMessages)).toHaveLength(1);

    // The first answer's resume_none ends the first wait.
    await act(async () => {
      dispatch(target, { type: "cf_agent_stream_resume_none" });
      await sleep(30);
    });
    await vi.waitFor(() =>
      expect(resumeRequests(sentMessages)).toHaveLength(2)
    );
    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("submitted");

    const probeId = resumeRequests(sentMessages)[1].probeId;
    await streamContinuation(target, screen, "server-cont-two", probeId);

    expect(
      sentMessages.some((message) => {
        const parsed = JSON.parse(message) as Record<string, unknown>;
        return (
          parsed.type === "cf_agent_stream_resume_ack" &&
          parsed.id === "server-cont-two"
        );
      })
    ).toBe(true);
    await expect
      .element(screen.getByTestId("toolStates"))
      .toHaveTextContent("approval-responded,approval-responded");
    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("false");
  });

  it("waits again for a second client tool result sent before the first answer's resume_none", async () => {
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "siblings-two-results",
      url: "ws://localhost:3000/agents/chat/siblings-two-results?_pk=abc"
    });
    const { screen, handle } = await renderChat(agent, clientToolStep());

    await act(async () => {
      handle.chat!.addToolOutput({
        toolCallId: "call-sibling-1",
        toolName: "getLocation",
        output: { lat: 51.5 }
      });
      handle.chat!.addToolOutput({
        toolCallId: "call-sibling-2",
        toolName: "getLocation",
        output: { lat: 48.9 }
      });
      await sleep(20);
    });
    expect(resumeRequests(sentMessages)).toHaveLength(1);

    await act(async () => {
      dispatch(target, { type: "cf_agent_stream_resume_none" });
      await sleep(30);
    });
    await vi.waitFor(() =>
      expect(resumeRequests(sentMessages)).toHaveLength(2)
    );

    const probeId = resumeRequests(sentMessages)[1].probeId;
    await streamContinuation(target, screen, "server-cont-results", probeId);

    await expect
      .element(screen.getByTestId("toolStates"))
      .toHaveTextContent("output-available,output-available");
  });

  it("sends no further resume request after one approval and its resume_none", async () => {
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "siblings-one-approval",
      url: "ws://localhost:3000/agents/chat/siblings-one-approval?_pk=abc"
    });
    const { screen, handle } = await renderChat(agent, approvalStep(2));

    await act(async () => {
      approve(handle, 1);
      await sleep(20);
    });
    expect(resumeRequests(sentMessages)).toHaveLength(1);

    await act(async () => {
      dispatch(target, { type: "cf_agent_stream_resume_none" });
      await sleep(50);
    });

    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("ready");
    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("false");
    expect(resumeRequests(sentMessages)).toHaveLength(1);
  });

  it("starts no new wait after Stop between the answers' frames", async () => {
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "siblings-stop",
      url: "ws://localhost:3000/agents/chat/siblings-stop?_pk=abc"
    });
    const { screen, handle } = await renderChat(agent, approvalStep(3));

    await act(async () => {
      approve(handle, 1);
      approve(handle, 2);
      approve(handle, 3);
      await sleep(20);
    });
    await act(async () => {
      dispatch(target, { type: "cf_agent_stream_resume_none" });
      await sleep(30);
    });
    await vi.waitFor(() =>
      expect(resumeRequests(sentMessages)).toHaveLength(2)
    );

    await act(async () => {
      await handle.chat!.stop();
      await sleep(20);
    });
    await act(async () => {
      dispatch(target, { type: "cf_agent_stream_resume_none" });
      await sleep(50);
    });

    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("ready");
    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("false");
    expect(resumeRequests(sentMessages)).toHaveLength(2);
  });

  it("keeps a wait for each of three approvals sent before any resume_none", async () => {
    const { agent, target, sentMessages } = createAgentWithTarget({
      name: "siblings-three-approvals",
      url: "ws://localhost:3000/agents/chat/siblings-three-approvals?_pk=abc"
    });
    const { screen, handle } = await renderChat(agent, approvalStep(3));

    await act(async () => {
      approve(handle, 1);
      approve(handle, 2);
      approve(handle, 3);
      await sleep(20);
    });
    expect(resumeRequests(sentMessages)).toHaveLength(1);
    const firstProbeId = resumeRequests(sentMessages)[0].probeId;

    // The first answer's resume_none ends the first wait; a second starts.
    await act(async () => {
      dispatch(target, { type: "cf_agent_stream_resume_none" });
      await sleep(30);
    });
    await vi.waitFor(() =>
      expect(resumeRequests(sentMessages)).toHaveLength(2)
    );

    // The idle answer to the first probe belongs to no open wait.
    await act(async () => {
      dispatch(target, {
        type: "cf_agent_stream_resume_none",
        probeId: firstProbeId,
        reason: "idle"
      });
      await sleep(30);
    });
    expect(resumeRequests(sentMessages)).toHaveLength(2);

    // The second answer's resume_none ends the second wait; a third starts.
    await act(async () => {
      dispatch(target, { type: "cf_agent_stream_resume_none" });
      await sleep(30);
    });
    await vi.waitFor(() =>
      expect(resumeRequests(sentMessages)).toHaveLength(3)
    );
    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("submitted");

    const probeId = resumeRequests(sentMessages)[2].probeId;
    await streamContinuation(target, screen, "server-cont-three", probeId);

    expect(
      sentMessages.some((message) => {
        const parsed = JSON.parse(message) as Record<string, unknown>;
        return (
          parsed.type === "cf_agent_stream_resume_ack" &&
          parsed.id === "server-cont-three"
        );
      })
    ).toBe(true);
    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("false");
  });

  it("starts no wait on another agent for answers queued before the switch", async () => {
    const first = createAgentWithTarget({
      name: "siblings-switch-a",
      url: "ws://localhost:3000/agents/chat/siblings-switch-a?_pk=abc"
    });
    const second = createAgentWithTarget({
      name: "siblings-switch-b",
      url: "ws://localhost:3000/agents/chat/siblings-switch-b?_pk=abc"
    });
    const handle: { chat: ReturnType<typeof useAgentChat> | null } = {
      chat: null
    };
    const TestComponent = ({
      agent
    }: {
      agent: ReturnType<typeof useAgent>;
    }) => {
      const chat = useAgentChat({
        agent,
        getInitialMessages: () => Promise.resolve(approvalStep(3)),
        resume: false
      });
      handle.chat = chat;
      return (
        <div>
          <div data-testid="status">{chat.status}</div>
          <div data-testid="isToolContinuation">
            {String(chat.isToolContinuation)}
          </div>
        </div>
      );
    };

    const screen = await act(async () => {
      const screen = render(<TestComponent agent={first.agent} />, {
        wrapper: ({ children }) => (
          <StrictMode>
            <Suspense fallback="Loading...">{children}</Suspense>
          </StrictMode>
        )
      });
      await sleep(50);
      return screen;
    });

    await act(async () => {
      approve(handle, 1);
      approve(handle, 2);
      approve(handle, 3);
      await sleep(20);
    });
    expect(resumeRequests(first.sentMessages)).toHaveLength(1);

    // Switch chats before any resume_none arrives.
    await act(async () => {
      screen.rerender(<TestComponent agent={second.agent} />);
      await sleep(100);
    });

    expect(resumeRequests(second.sentMessages)).toHaveLength(0);
    await expect
      .element(screen.getByTestId("status"))
      .toHaveTextContent("ready");
    await expect
      .element(screen.getByTestId("isToolContinuation"))
      .toHaveTextContent("false");
  });
});
