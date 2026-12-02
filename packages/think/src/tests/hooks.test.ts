import { stableHash } from "../action-ledger";
import { describe, expect, it, vi } from "vitest";
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { subscribe } from "agents/observability";
import type { UIMessage } from "ai";

const MSG_CHAT_REQUEST = "cf_agent_use_chat_request";
const MSG_CHAT_RESPONSE = "cf_agent_use_chat_response";
const MSG_TOOL_APPROVAL = "cf_agent_tool_approval";

async function connectWS(agentClass: string, room: string) {
  const slug = agentClass
    .replace(/([a-z])([A-Z])/g, "$1-$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .toLowerCase();
  const res = await exports.default.fetch(
    `http://example.com/agents/${slug}/${room}`,
    { headers: { Upgrade: "websocket" } }
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket as WebSocket;
  expect(ws).toBeDefined();
  ws.accept();
  return ws;
}

function waitForDone(
  ws: WebSocket,
  timeout = 10000
): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const messages: Array<Record<string, unknown>> = [];
    const timer = setTimeout(
      () => reject(new Error("Timeout waiting for done")),
      timeout
    );
    const handler = (e: MessageEvent) => {
      try {
        const msg = JSON.parse(e.data as string) as Record<string, unknown>;
        messages.push(msg);
        if (msg.type === MSG_CHAT_RESPONSE && msg.done === true) {
          clearTimeout(timer);
          ws.removeEventListener("message", handler);
          resolve(messages);
        }
      } catch {
        // ignore non-JSON frames
      }
    };
    ws.addEventListener("message", handler);
  });
}

function closeWS(ws: WebSocket): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 200);
    ws.addEventListener(
      "close",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
    ws.close();
  });
}

function sendChatRequest(ws: WebSocket, text: string) {
  const userMessage: UIMessage = {
    id: crypto.randomUUID(),
    role: "user",
    parts: [{ type: "text", text }]
  };
  ws.send(
    JSON.stringify({
      type: MSG_CHAT_REQUEST,
      id: crypto.randomUUID(),
      init: {
        method: "POST",
        body: JSON.stringify({ messages: [userMessage] })
      }
    })
  );
}

function eventTypes(events: string[]): string[] {
  return events.map((event) => (JSON.parse(event) as { type: string }).type);
}

function websocketChunkTypes(
  messages: Array<Record<string, unknown>>
): string[] {
  return messages
    .filter((msg) => msg.type === MSG_CHAT_RESPONSE && msg.done === false)
    .map((msg) => JSON.parse(msg.body as string) as { type: string })
    .map((chunk) => chunk.type);
}

async function freshAgent(name: string) {
  return getAgentByName(env.ThinkTestAgent, name);
}

async function freshProgrammaticAgent(name: string) {
  return getAgentByName(env.ThinkProgrammaticTestAgent, name);
}

async function freshToolAgent(name: string) {
  return getAgentByName(env.ThinkToolsTestAgent, name);
}

async function freshLoopToolAgent(name: string) {
  return getAgentByName(env.LoopToolTestAgent, name);
}

// ── beforeTurn ──────────────────────────────────────────────────

describe("Think — beforeTurn hook", () => {
  it("receives correct TurnContext with system prompt and tools", async () => {
    const agent = await freshAgent("hook-bt-ctx");
    await agent.testChat("Hello");

    const log = await agent.getBeforeTurnLog();
    expect(log).toHaveLength(1);
    expect(log[0].system).toContain("You are a careful, capable assistant");
    expect(log[0].system).toContain("You are running inside a Think agent.");
    expect(log[0].system).toContain("agent workspace");
    expect(log[0].continuation).toBe(false);
    expect(log[0].toolNames).toContain("read");
    expect(log[0].toolNames).toContain("write");
  });

  it("fires on every turn", async () => {
    const agent = await freshAgent("hook-bt-multi");
    await agent.testChat("First");
    await agent.testChat("Second");

    const log = await agent.getBeforeTurnLog();
    expect(log).toHaveLength(2);
  });

  it("fires from chat() sub-agent path", async () => {
    const agent = await freshAgent("hook-bt-chat");
    await agent.testChat("Via chat()");

    const log = await agent.getBeforeTurnLog();
    expect(log).toHaveLength(1);
    expect(log[0].continuation).toBe(false);
  });

  it("routes a Workers AI model through the gateway from getGateway (#2262)", async () => {
    const agent = await freshAgent("gateway-cf");
    const gateway = { id: "clutch", metadata: { role: "support", siteId: 7 } };
    const { models, calls } = await agent.resolveModelGatewayForTest(
      "@cf/qwen/qwen3.8-27b",
      gateway
    );

    expect(models).toEqual(["@cf/qwen/qwen3.8-27b"]);
    expect(calls).toEqual([
      {
        kind: "run",
        model: "@cf/qwen/qwen3.8-27b",
        gateway
      }
    ]);
  });

  it("routes a catalog model through the gateway from getGateway (#2262)", async () => {
    const agent = await freshAgent("gateway-catalog");
    const { models, calls } = await agent.resolveModelGatewayForTest(
      "openai/gpt-5-mini",
      { id: "clutch", metadata: { role: "support" } }
    );

    expect(models).toEqual(["openai/gpt-5-mini"]);
    expect(calls).toEqual([
      {
        kind: "run",
        model: "openai/gpt-5-mini",
        gateway: { id: "clutch", metadata: { role: "support" } }
      }
    ]);
  });

  it("keeps the default gateway when getGateway returns undefined", async () => {
    const agent = await freshAgent("gateway-default");
    const cf = await agent.resolveModelGatewayForTest(
      "@cf/qwen/qwen3.8-27b",
      null
    );
    expect(cf.calls).toEqual([
      { kind: "run", model: "@cf/qwen/qwen3.8-27b", gateway: null }
    ]);

    const catalog = await (
      await freshAgent("gateway-default-catalog")
    ).resolveModelGatewayForTest("openai/gpt-5-mini", null);
    expect(catalog.calls.map((call) => call.gateway?.id)).toEqual(["default"]);
  });

  it("routes @hf/ ids to Workers AI like @cf/ ids", async () => {
    const agent = await freshAgent("resolve-hf");
    const { calls } = await agent.resolveModelGatewayForTest(
      "@hf/nousresearch/hermes-2-pro-mistral-7b",
      null
    );
    expect(calls).toEqual([
      {
        kind: "run",
        model: "@hf/nousresearch/hermes-2-pro-mistral-7b",
        gateway: null
      }
    ]);
  });

  it.each([
    "gpt-5",
    "",
    "openai/",
    "/gpt-5",
    "@",
    "@bad",
    "@cf/",
    "@hf/",
    "@openai/gpt-5"
  ])(
    "rejects the malformed model id %j before touching the AI binding",
    async (model) => {
      const agent = await freshAgent(`resolve-invalid-${model || "empty"}`);
      const message = await agent.resolveModelErrorForTest(model);
      expect(message).toContain(`Invalid model id ${JSON.stringify(model)}`);
      expect(message).toContain("@cf/");
      expect(message).toContain("<provider>/<model>");
    }
  );

  it("explains a missing AI binding for a valid string model id", async () => {
    const agent = await freshAgent("resolve-missing-binding");
    const message = await agent.resolveModelErrorForTest(
      "@cf/qwen/qwen3.8-27b"
    );
    expect(message).toContain('Workers AI binding named "AI"');
    expect(message).toContain("getAIBinding()");
  });

  it("returns a LanguageModel object unchanged", async () => {
    const agent = await freshAgent("resolve-passthrough");
    expect(await agent.resolveModelPassesThroughObjectForTest()).toBe(true);
  });

  it.each(["beforeTurn", "beforeStep"] as const)(
    "resolves a string model returned from %s",
    async (hook) => {
      const agent = await freshAgent(`resolve-hook-${hook}`);
      const { models, calls } = await agent.runTurnWithStringModelForTest(
        hook,
        "@cf/qwen/qwen3.8-27b"
      );
      expect(models).toContain("@cf/qwen/qwen3.8-27b");
      expect(calls.map((call) => call.model)).toContain("@cf/qwen/qwen3.8-27b");
    }
  );

  it("does not resolve the default model when beforeTurn overrides it", async () => {
    const agent = await freshAgent(`model-override-${crypto.randomUUID()}`);
    const { result, gatewayModels } =
      await agent.testChatWithBeforeTurnModelOverrideForTest();

    expect(result.error).toBeUndefined();
    expect(result.done).toBe(true);
    expect(gatewayModels).toEqual([]);
  });

  it("rejects a getGateway that returns a Promise with a clear error", async () => {
    const agent = await freshAgent(`gateway-async-${crypto.randomUUID()}`);

    await expect(agent.resolveModelWithAsyncGatewayForTest()).resolves.toMatch(
      /getGateway\(\) returned a Promise/
    );
  });

  it("carries the turn's request id, trigger and abort signal", async () => {
    const agent = await freshAgent("hook-bt-identity");
    await agent.testChat("First");
    await agent.testChat("Second");

    const log = await agent.getTurnIdentityLogForTest();
    expect(log).toHaveLength(2);
    expect(log.map((entry) => entry.requestId)).toEqual(
      await agent.getResponseRequestIdsForTest()
    );
    expect(log[0].requestId).not.toBe(log[1].requestId);
    for (const entry of log) {
      expect(entry.trigger).toBe("rpc");
      expect(entry.hasAbortSignal).toBe(true);
      expect(entry.activeRequestId).toBe(entry.requestId);
      expect(entry.activeTrigger).toBe("rpc");
      expect(entry.messengerThreadId).toBeNull();
    }
    expect(await agent.getActiveTurnForTest()).toBeNull();
  });

  it("gives each concurrent messenger turn its own thread", async () => {
    const agent = await freshAgent("hook-bt-messenger-race");
    await agent.runConcurrentMessengerTurnsForTest();

    const log = await agent.getTurnIdentityLogForTest();
    expect(
      log
        .map((entry) => ({
          input: entry.input,
          thread: entry.messengerThreadId,
          getMessengerContext: entry.getMessengerThreadId
        }))
        .sort((a, b) => a.input.localeCompare(b.input))
    ).toEqual([
      {
        input: expect.stringContaining("from thread a"),
        thread: "thread-a",
        getMessengerContext: "thread-a"
      },
      {
        input: expect.stringContaining("from thread b"),
        thread: "thread-b",
        getMessengerContext: "thread-b"
      }
    ]);
    // Turn A read its context again after turn B had been admitted.
    expect(await agent.getHeldMessengerThreadIdForTest()).toBe("thread-a");
  });

  it("captures continuation flag from programmatic path", async () => {
    const agent = await freshProgrammaticAgent("hook-bt-save");
    await agent.testChat("First message");
    const opts = await agent.getCapturedOptions();
    expect(opts).toHaveLength(1);
    expect(opts[0].continuation).toBe(false);
  });
});

// ── beforeStep ─────────────────────────────────────────────────

describe("Think — beforeStep hook", () => {
  it("receives the AI SDK prepareStep context before each step", async () => {
    const agent = await freshAgent("hook-bs-ctx");
    await agent.testChat("Hello");

    const log = await agent.getBeforeStepLog();
    expect(log.length).toBeGreaterThan(0);
    expect(log[0].stepNumber).toBe(0);
    expect(log[0].previousStepCount).toBe(0);
    expect(log[0].messageCount).toBeGreaterThan(0);
    expect(log[0].modelId).toBe("mock-model");
  });

  it("can override the model for a step", async () => {
    const agent = await freshAgent("hook-bs-model");
    await agent.setStepModelOverride("Overridden from beforeStep");
    await agent.testChat("Hello");

    const log = await agent.getStepLog();
    expect(log.length).toBeGreaterThan(0);
    expect(log[0].text).toBe("Overridden from beforeStep");
  });

  it("awaits async beforeStep hooks before continuing the step", async () => {
    // Regression for the Promise<StepConfig | void> return path. The
    // wrapper must `await` `this.beforeStep(event)` so a delayed override
    // still applies and the step waits on slow-to-resolve hooks.
    const agent = await freshAgent("hook-bs-async");
    await agent.setBeforeStepAsyncDelay(5);
    await agent.setStepModelOverride("Async override applied");
    await agent.testChat("Hello async");

    const log = await agent.getStepLog();
    expect(log[0].text).toBe("Async override applied");
  });

  it("sends a step's structured system message", async () => {
    const agent = await freshToolAgent("hook-bs-system");
    await agent.setStepSystemForTest("Answer in JSON");
    await agent.testChat("call echo");
    const [first] = await agent.getToolPrompts();
    expect(first).toContain("Answer in JSON");
  });

  it("sends a rewritten turn's tool result when the tool changed the context", async () => {
    const agent = await getAgentByName(
      env.ThinkRewriteContextTestAgent,
      `hook-bt-rewrite-ctx-${crypto.randomUUID()}`
    );
    await agent.rewriteTurnMessagesForTest();
    await agent.testChat("the original ask");
    const prompts = await agent.getToolPrompts();
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    // The call after the tool has its result, not only the rewritten ask.
    expect(prompts[1]).toContain("the rewritten ask");
    expect(prompts[1]).toContain("echo-written:");
  });

  it("keeps reasoning stored earlier when a continuation that hides reasoning fails", async () => {
    const agent = await getAgentByName(
      env.ThinkRewriteContextTestAgent,
      `hook-hidden-reasoning-cont-${crypto.randomUUID()}`
    );
    await agent.useReasoningModelForTest();
    await agent.testChat("think, then echo");
    expect(JSON.stringify(await agent.getMessages())).toContain(
      "signed-thought"
    );
    await agent.stopSendingReasoningForTest();
    await agent.failAfterReasoningForTest();
    await agent.continueForTest();
    expect(JSON.stringify(await agent.getMessages())).toContain(
      "signed-thought"
    );
  });

  it("stores no unsent reasoning for a turn that fails after it", async () => {
    const agent = await getAgentByName(
      env.ThinkRewriteContextTestAgent,
      `hook-hidden-reasoning-fail-${crypto.randomUUID()}`
    );
    await agent.hideReasoningForTest();
    await agent.failAfterReasoningForTest();
    await agent.testChat("think, then echo, then fail");
    const messages = (await agent.getMessages()) as UIMessage[];
    // The reply up to the failure is kept, the tool's result in it...
    const reply = messages.find((m) => m.role === "assistant");
    expect(JSON.stringify(reply?.parts)).toContain("echo-written:");
    // ...without the reasoning the turn never sent.
    expect(JSON.stringify(messages)).not.toContain("signed-thought");
  });

  it("keeps unsent reasoning for the turn's next model call", async () => {
    const agent = await getAgentByName(
      env.ThinkRewriteContextTestAgent,
      `hook-hidden-reasoning-${crypto.randomUUID()}`
    );
    await agent.hideReasoningForTest();
    const result = await agent.testChat("think, then echo");
    expect(result.done).toBe(true);
    // The client stream has none of it...
    expect(JSON.stringify(result.events)).not.toContain("signed-thought");
    // ...but the call after the tool sends it back, as a provider's signed
    // reasoning must be.
    const prompts = await agent.getReasoningPrompts();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("signed-thought");
    // With the provider's signature on it.
    expect(prompts[1]).toContain("sig-r1");
  });

  it("sends a continued rewritten turn's earlier tool call once", async () => {
    const agent = await getAgentByName(
      env.ThinkRewriteContextTestAgent,
      `hook-bt-rewrite-cont-${crypto.randomUUID()}`
    );
    await agent.lookupOnContinueForTest();
    await agent.testChat("the first ask");
    await agent.rewriteKeepingHistoryForTest();
    await agent.continueForTest();
    const prompts = await agent.getLookupPrompts();
    // echo, its answer; then the continuation's lookup call, and the call
    // after lookup.
    expect(prompts).toHaveLength(4);
    const count = (prompt: string) => prompt.split('"tc-echo-1"').length - 1;
    // The echo call and its result, once each.
    expect(count(prompts[2])).toBe(2);
    expect(count(prompts[3])).toBe(2);
  });

  it("keeps the messages beforeTurn rewrote for every model call of the turn", async () => {
    const agent = await freshToolAgent("hook-bt-rewrite");
    await agent.rewriteTurnMessagesForTest();
    await agent.testChat("the original ask");
    const prompts = await agent.getToolPrompts();
    // The tool call, then the answer after its result.
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    for (const prompt of prompts) {
      expect(prompt).toContain("the rewritten ask");
      expect(prompt).not.toContain("the original ask");
    }
    // The second call has the tool's result too.
    expect(prompts[1]).toContain("echo");
  });

  it("ends a step that ran a tool before the next step's beforeStep", async () => {
    const agent = await freshToolAgent("hook-bs-order");
    await agent.testChat("Run a tool");
    // Step 0 called a tool; it ends (with its call) before step 1 starts.
    expect(await agent.getStepHookOrderForTest()).toEqual([
      "before:0",
      "end:1",
      "before:1",
      "end:0"
    ]);
  });

  it("fires once per step across a tool-call loop with growing previous-step state", async () => {
    // Regression: beforeStep must fire for every model step in the
    // agentic loop, and `ctx.steps` / `ctx.stepNumber` must reflect the
    // accumulating history. The tool-calling agent does step 0 (emits
    // tool-call), tool executes, then step 1 (emits final text).
    const agent = await freshToolAgent("hook-bs-multistep");
    await agent.testChat("Run a tool");

    const log = await agent.getBeforeStepLog();
    // Two model steps in the tool-call → answer flow.
    expect(log.length).toBeGreaterThanOrEqual(2);
    expect(log[0].stepNumber).toBe(0);
    expect(log[0].previousStepCount).toBe(0);
    expect(log[0].previousToolResultCount).toBe(0);
    // After step 0 ran a tool, step 1's context sees one prior step
    // and one prior tool result.
    expect(log[1].stepNumber).toBe(1);
    expect(log[1].previousStepCount).toBe(1);
    expect(log[1].previousToolResultCount).toBe(1);
  });
});

// ── onStepFinish ────────────────────────────────────────────────

describe("Think — onStepEnd hook", () => {
  it("fires after step completes with correct data", async () => {
    const agent = await freshAgent("hook-sf-1");
    await agent.testChat("Hello");

    const log = await agent.getStepLog();
    expect(log.length).toBeGreaterThan(0);
    expect(log[0].finishReason).toBe("stop");
  });

  it("forwards the AI SDK's full StepResult — text and usage", async () => {
    // Regression for #1339 — ctx should expose the full AI SDK StepResult,
    // not a hand-picked subset. Verify text and the real usage fields make
    // it through (mock model emits "Hello from the assistant!" with
    // inputTokens=10, outputTokens=5).
    const agent = await freshAgent("hook-sf-shape");
    await agent.setResponse("Hello from the assistant!");
    await agent.testChat("Hello");

    const log = await agent.getStepLog();
    expect(log.length).toBeGreaterThan(0);
    expect(log[0].text).toBe("Hello from the assistant!");
    expect(log[0].inputTokens).toBe(10);
    expect(log[0].outputTokens).toBe(5);
  });

  it("forwards typed toolCalls/toolResults arrays", async () => {
    // The mock tool model emits one `echo` tool call and the loop
    // continues until the model produces final text. Verify both the
    // tool-call step and the final step are observed.
    const agent = await freshLoopToolAgent("hook-sf-tools");
    await agent.testChat("Use echo");

    const log = await agent.getStepLog();
    expect(log.length).toBeGreaterThanOrEqual(2);
    const toolStep = log.find((s) => s.toolCallCount > 0);
    expect(toolStep).toBeDefined();
    expect(toolStep!.toolResultCount).toBeGreaterThan(0);
  });
});

// ── beforeToolCall / afterToolCall ──────────────────────────────

describe("Think — tool-call hooks expose typed input/output", () => {
  it("beforeToolCall receives toolName and typed input", async () => {
    // Regression for #1339 — ctx.input was always {} because the wrapper
    // read tc.args (AI SDK uses .input). Verify the real input flows.
    const agent = await freshLoopToolAgent("hook-tc-input");
    await agent.testChat("Use echo");

    const log = await agent.getBeforeToolCallLog();
    expect(log.length).toBeGreaterThan(0);
    expect(log[0].toolName).toBe("echo");
    expect(JSON.parse(log[0].inputJson)).toEqual({ message: "ping" });
  });

  it("beforeToolCall and tool execute see the turn's request id", async () => {
    const agent = await freshLoopToolAgent("hook-tc-identity");
    await agent.testChat("Use echo");

    const identity = await agent.getToolCallIdentityForTest();
    expect(identity.onChatResponse).toHaveLength(1);
    const [requestId] = identity.onChatResponse;
    expect(identity.beforeToolCall.length).toBeGreaterThan(0);
    expect(identity.beforeToolCall.every((id) => id === requestId)).toBe(true);
    expect(identity.execute.length).toBeGreaterThan(0);
    expect(identity.execute.every((id) => id === requestId)).toBe(true);
    expect(identity.afterToolCall.length).toBeGreaterThan(0);
    expect(identity.afterToolCall.every((id) => id === requestId)).toBe(true);

    // Work the tool left behind runs after the turn ended.
    await agent.releaseDetachedToolWorkForTest();
    const later = await agent.getToolCallIdentityForTest();
    expect(later.detached.length).toBeGreaterThan(0);
    expect(later.detached.every((id) => id === null)).toBe(true);
    expect(later.detachedChannel.every((channel) => channel === null)).toBe(
      true
    );
  });

  it("work a tool left behind does not see a later turn's channel", async () => {
    const agent = await freshLoopToolAgent("hook-tc-leftover-channel");
    await agent.testChat("Use echo");

    // The next turn runs on the voice channel; its tool releases the work the
    // first turn's tool left behind and waits for it.
    await agent.releaseLeftoverInNextToolForTest();
    const second = await agent.testChatOnChannel("Use echo", "voice");
    expect(second.done).toBe(true);

    const identity = await agent.getToolCallIdentityForTest();
    expect(identity.executeChannel).toEqual([null, "voice"]);
    expect(identity.detached).toEqual([null]);
    expect(identity.detachedChannel).toEqual([null]);
    // Without a channel of its own the notice routes to the web transcript,
    // not the voice turn that happened to be running.
    expect(identity.detachedNotice).toEqual(["delivered"]);
    const messages = (await agent.getMessages()) as UIMessage[];
    expect(
      messages.some((message) =>
        message.parts.some(
          (part) => part.type === "text" && part.text === "leftover notice"
        )
      )
    ).toBe(true);
  });

  it("afterToolCall receives typed output (was always undefined before)", async () => {
    const agent = await freshLoopToolAgent("hook-tc-output");
    await agent.testChat("Use echo");

    const log = await agent.getAfterToolCallLog();
    expect(log.length).toBeGreaterThan(0);
    expect(log[0].toolName).toBe("echo");
    expect(JSON.parse(log[0].inputJson)).toEqual({ message: "ping" });
    // Mock tool returns "pong: ping"
    expect(JSON.parse(log[0].outputJson)).toBe("pong: ping");
    expect(JSON.parse(log[0].toolOutputJson)).toEqual({
      type: "tool-result",
      output: "pong: ping"
    });
    expect(typeof log[0].toolExecutionMs).toBe("number");
    expect(log[0].durationMs).toBe(log[0].toolExecutionMs);
  });
});

// ── Actions ──────────────────────────────────────────────────────

describe("Think — actions compile into guarded tools", () => {
  it("executes an action through the tool-call hooks", async () => {
    const agent = await freshToolAgent("action-default");
    await agent.useEchoActionForTest();
    await agent.testChat("call echo action");

    const before = await agent.getBeforeToolCallLog();
    expect(before.length).toBeGreaterThan(0);
    expect(before[0].toolName).toBe("echo");
    expect(JSON.parse(before[0].inputJson)).toEqual({ message: "hello" });

    const after = await agent.getAfterToolCallLog();
    expect(after.length).toBeGreaterThan(0);
    expect(JSON.parse(after[0].outputJson)).toBe("action echo: hello");

    const probe = await agent.getActionProbe();
    expect(probe.count).toBe(1);
    expect(probe.context?.requestId).not.toBe("");
    expect(probe.context?.toolCallId).toBe("tc1");
    expect(probe.context?.messageCount).toBeGreaterThan(0);
  });

  it("allows permissioned actions by default", async () => {
    const agent = await freshToolAgent("action-permission-default");
    await agent.useEchoActionForTest("permission");
    await agent.testChat("call echo action");

    expect((await agent.getActionProbe()).count).toBe(1);
    const after = await agent.getAfterToolCallLog();
    expect(JSON.parse(after[0].outputJson)).toBe("action echo: hello");
  });

  it("denies permissioned actions before execute", async () => {
    const agent = await freshToolAgent("action-permission-denied");
    await agent.useEchoActionForTest("permission");
    await agent.setActionGrantedPermissions([]);
    await agent.testChat("call echo action");

    expect((await agent.getActionProbe()).count).toBe(0);
    const after = await agent.getAfterToolCallLog();
    expect(JSON.parse(after[0].outputJson)).toEqual({
      error: {
        name: "ActionAuthorizationError",
        message: "Missing required permission: echo:run",
        permissions: ["echo:run"]
      }
    });
  });

  it("maps thrown action errors to structured tool output", async () => {
    const agent = await freshToolAgent("action-throw");
    await agent.useEchoActionForTest("throw");
    await agent.testChat("call echo action");

    const after = await agent.getAfterToolCallLog();
    expect(after.length).toBeGreaterThan(0);
    expect(JSON.parse(after[0].outputJson)).toEqual({
      error: { name: "Error", message: "action failed" }
    });
  });

  it("times out actions with a structured tool output", async () => {
    const agent = await freshToolAgent("action-timeout");
    await agent.useEchoActionForTest("timeout");
    await agent.testChat("call echo action");

    const after = await agent.getAfterToolCallLog();
    expect(after.length).toBeGreaterThan(0);
    const output = JSON.parse(after[0].outputJson) as {
      error?: { message?: string };
    };
    expect(output.error?.message).toContain("timed out");
  });

  it("truncates oversized action outputs before model consumption", async () => {
    const agent = await freshToolAgent("action-large-output");
    await agent.useEchoActionForTest("large-output");
    await agent.testChat("call echo action");

    const after = await agent.getAfterToolCallLog();
    expect(after.length).toBeGreaterThan(0);
    const output = JSON.parse(after[0].outputJson) as string;
    expect(output).toContain("[truncated");
    expect(output.length).toBeLessThan(22_000);
  });

  it("normalizes non-JSON-safe action outputs before model consumption", async () => {
    const agent = await freshToolAgent("action-non-json-output");
    await agent.useEchoActionForTest("non-json-output");
    await agent.testChat("call echo action");

    const after = await agent.getAfterToolCallLog();
    expect(after.length).toBeGreaterThan(0);
    expect(JSON.parse(after[0].outputJson)).toEqual({
      count: "12n",
      self: "[Circular]"
    });
  });

  // The ledger through turns, as an app reaches it: each turn, on a cleared
  // conversation, has the model call the echo action once (call `tc1`).
  async function ledgerTurn(
    agent: Awaited<ReturnType<typeof freshToolAgent>>
  ): Promise<unknown> {
    await agent.clearMessages();
    const before = (await agent.getAfterToolCallLog()).length;
    await agent.testChat("call echo action");
    const after = await agent.getAfterToolCallLog();
    expect(after.length).toBe(before + 1);
    const last = after[after.length - 1]?.outputJson;
    return last === undefined ? undefined : JSON.parse(last);
  }

  it("replays a settled action on a later turn without running it again", async () => {
    const agent = await freshToolAgent(
      `action-ledger-turn-replay-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-key");
    await agent.setActionIdempotencyKey("turn-replay");
    expect(await ledgerTurn(agent)).toBe("action echo: hello");
    expect(await ledgerTurn(agent)).toBe("action echo: hello");
    expect((await agent.getActionProbe()).count).toBe(1);
    expect(await agent.listActionLedgerRowsForTest()).toMatchObject([
      { key: "action:echo:turn-replay", status: "settled" }
    ]);
  });

  it("replays a void action as void on a later turn", async () => {
    const agent = await freshToolAgent(
      `action-ledger-turn-void-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-void");
    expect(await ledgerTurn(agent)).toBeUndefined();
    expect(await ledgerTurn(agent)).toBeUndefined();
    expect((await agent.getActionProbe()).count).toBe(1);
    expect(await agent.listActionLedgerRowsForTest()).toMatchObject([
      {
        status: "settled",
        result_json: JSON.stringify({ valuePresent: false })
      }
    ]);
  });

  it("replays a capped output on a later turn as it was first answered", async () => {
    const agent = await freshToolAgent(
      `action-ledger-turn-oversize-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-oversize-output");
    await agent.setActionIdempotencyKey("turn-oversize");
    const first = (await ledgerTurn(agent)) as string;
    expect(first.length).toBeLessThan(25_000);
    expect(first).toContain("[truncated");
    expect(await ledgerTurn(agent)).toBe(first);
    expect((await agent.getActionProbe()).count).toBe(1);
  });

  it("answers a key conflict on a turn whose input differs from the settled row", async () => {
    const agent = await freshToolAgent(
      `action-ledger-turn-conflict-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-key");
    await agent.setActionIdempotencyKey("turn-conflict");
    await agent.insertActionLedgerRowForTest({
      key: "action:echo:turn-conflict",
      status: "settled",
      input: { message: "different" },
      output: "action echo: different"
    });
    expect(await ledgerTurn(agent)).toEqual({
      error: {
        name: "ActionKeyConflict",
        message:
          'Idempotency key "action:echo:turn-conflict" for action "echo" was reused with different input. This is a programming error; do not retry.'
      }
    });
    expect((await agent.getActionProbe()).count).toBe(0);
  });

  it("reclaims a stale pending row on a turn once its lease has passed, and runs it once", async () => {
    const agent = await freshToolAgent(
      `action-ledger-turn-reclaim-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-key");
    await agent.setActionIdempotencyKey("turn-reclaim");
    await agent.setActionLedgerPendingRetryLeaseForTest(50);
    await agent.insertActionLedgerRowForTest({
      key: "action:echo:turn-reclaim",
      status: "pending",
      updatedAt: Date.now() - 1_000
    });
    expect(await ledgerTurn(agent)).toBe("action echo: hello");
    expect(await ledgerTurn(agent)).toBe("action echo: hello");
    expect((await agent.getActionProbe()).count).toBe(1);
    expect(await agent.listActionLedgerRowsForTest()).toMatchObject([
      { key: "action:echo:turn-reclaim", status: "settled" }
    ]);
  });

  it("leaves a stale pending row alone on a turn when the lease is off or the key is a fallback", async () => {
    const off = await freshToolAgent(
      `action-ledger-turn-lease-off-${crypto.randomUUID()}`
    );
    await off.useEchoActionForTest("ledger-key");
    await off.setActionIdempotencyKey("turn-lease-off");
    await off.setActionLedgerPendingRetryLeaseForTest(false);
    await off.insertActionLedgerRowForTest({
      key: "action:echo:turn-lease-off",
      status: "pending",
      updatedAt: Date.now() - 60_000
    });
    expect(await ledgerTurn(off)).toMatchObject({
      error: { name: "ActionPendingError" }
    });
    expect((await off.getActionProbe()).count).toBe(0);

    // No idempotency key: the row is keyed by the call, never reclaimed.
    const fallback = await freshToolAgent(
      `action-ledger-turn-fallback-${crypto.randomUUID()}`
    );
    await fallback.useEchoActionForTest("default");
    await fallback.setActionLedgerPendingRetryLeaseForTest(50);
    await fallback.insertActionLedgerRowForTest({
      key: "tool:tc1",
      status: "pending",
      updatedAt: Date.now() - 1_000
    });
    expect(await ledgerTurn(fallback)).toMatchObject({
      error: { name: "ActionPendingError" }
    });
    expect((await fallback.getActionProbe()).count).toBe(0);
  });

  it("runs a failed action again on a later turn, from a fresh or a reclaimed row", async () => {
    const agent = await freshToolAgent(
      `action-ledger-turn-throw-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-throw");
    await agent.setActionIdempotencyKey("turn-throw");
    await agent.setActionLedgerPendingRetryLeaseForTest(50);
    await agent.insertActionLedgerRowForTest({
      key: "action:echo:turn-throw",
      status: "pending",
      updatedAt: Date.now() - 1_000
    });
    const failed = {
      error: { name: "Error", message: "ledger action failed" }
    };
    expect(await ledgerTurn(agent)).toEqual(failed);
    expect(await ledgerTurn(agent)).toEqual(failed);
    expect((await agent.getActionProbe()).count).toBe(2);
    expect(await agent.listActionLedgerRowsForTest()).toEqual([]);
  });

  it("keeps no row for an action whose result cannot be stored, on a turn", async () => {
    const agent = await freshToolAgent(
      `action-ledger-turn-symbol-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-symbol-output");
    await agent.setActionIdempotencyKey("turn-symbol");
    await agent.testChat("call echo action");
    expect((await agent.getActionProbe()).count).toBe(1);
    expect(await agent.listActionLedgerRowsForTest()).toEqual([]);
  });

  it("runs a ledgered action with the connection of the tab whose turn called it", async () => {
    const room = `action-ledger-turn-connection-${crypto.randomUUID()}`;
    const agent = await freshToolAgent(room);
    await agent.useEchoActionForTest("ledger-key");
    await agent.setActionIdempotencyKey("turn-connection");
    const ws = await connectWS("ThinkToolsTestAgent", room);
    const done = waitForDone(ws);
    sendChatRequest(ws, "call echo action");
    await done;
    const { ran, open } = await agent.actionConnectionForTest();
    expect(open).toHaveLength(1);
    expect(ran).toBe(open[0]);
    await closeWS(ws);
  });

  it("runs a keyed action once when a turn's step calls it twice", async () => {
    const agent = await freshToolAgent(
      `action-ledger-turn-twice-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-slow");
    await agent.setActionIdempotencyKey("turn-twice");
    await agent.setActionDelayForTest(50);
    await agent.setEchoCallsForTest(2);
    await agent.testChat("call echo action");
    const outputs = (await agent.getAfterToolCallLog()).map((entry) =>
      JSON.parse(entry.outputJson)
    );
    expect(outputs).toEqual(["action echo: hello", "action echo: hello"]);
    expect((await agent.getActionProbe()).count).toBe(1);
    expect(await agent.listActionLedgerRowsForTest()).toMatchObject([
      { key: "action:echo:turn-twice", status: "settled" }
    ]);
  });

  it("answers a key conflict to a turn's second call with another input while the first still runs", async () => {
    const agent = await freshToolAgent(
      `action-ledger-turn-running-conflict-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-slow");
    await agent.setActionIdempotencyKey("turn-running-conflict");
    await agent.setActionDelayForTest(50);
    await agent.setEchoInputsForTest(["hello", "different"]);
    await agent.testChat("call echo action");
    const outputs = (await agent.getAfterToolCallLog()).map((entry) =>
      JSON.parse(entry.outputJson)
    );
    // One step, both calls at once: the first runs, the second is answered
    // the conflict, not the first one's value.
    expect(outputs).toContainEqual("action echo: hello");
    expect(outputs).toContainEqual(
      expect.objectContaining({
        error: expect.objectContaining({ name: "ActionKeyConflict" })
      })
    );
    expect(outputs).toHaveLength(2);
    expect((await agent.getActionProbe()).count).toBe(1);
  });

  it("runs a stale pending row once when a turn's step reclaims it twice at once", async () => {
    const agent = await freshToolAgent(
      `action-ledger-turn-reclaim-twice-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-slow");
    await agent.setActionIdempotencyKey("turn-reclaim-twice");
    await agent.setActionDelayForTest(50);
    await agent.setActionLedgerPendingRetryLeaseForTest(50);
    await agent.insertActionLedgerRowForTest({
      key: "action:echo:turn-reclaim-twice",
      status: "pending",
      updatedAt: Date.now() - 1_000
    });
    await agent.setEchoCallsForTest(2);
    await agent.testChat("call echo action");
    const outputs = (await agent.getAfterToolCallLog()).map((entry) =>
      JSON.parse(entry.outputJson)
    );
    expect(outputs).toEqual(["action echo: hello", "action echo: hello"]);
    expect((await agent.getActionProbe()).count).toBe(1);
    expect(await agent.listActionLedgerRowsForTest()).toMatchObject([
      { key: "action:echo:turn-reclaim-twice", status: "settled" }
    ]);
  });

  it("records and replays settled action ledger rows", async () => {
    const agent = await freshToolAgent(
      `action-ledger-replay-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-key");
    await agent.setActionIdempotencyKey("replay-key");

    await expect(agent.executeEchoActionToolForTest()).resolves.toBe(
      "action echo: hello"
    );
    expect((await agent.getActionProbe()).count).toBe(1);
    expect(await agent.listActionLedgerRowsForTest()).toMatchObject([
      {
        key: "action:echo:replay-key",
        action_name: "echo",
        status: "settled"
      }
    ]);

    await expect(agent.executeEchoActionToolForTest()).resolves.toBe(
      "action echo: hello"
    );
    expect((await agent.getActionProbe()).count).toBe(1);
  });

  it("records an action output past the row limit, capped, and replays it", async () => {
    const agent = await freshToolAgent(
      `action-ledger-oversize-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-oversize-output");
    await agent.setActionIdempotencyKey("oversize-key");

    const first = (await agent.executeEchoActionToolForTest()) as string;
    expect(first.length).toBeLessThan(25_000);
    expect(first).toContain("[truncated");
    expect(await agent.listActionLedgerRowsForTest()).toMatchObject([
      { key: "action:echo:oversize-key", status: "settled" }
    ]);
    await expect(agent.executeEchoActionToolForTest()).resolves.toBe(first);
    expect((await agent.getActionProbe()).count).toBe(1);
  });

  it("returns a programming error for action ledger key/input conflicts", async () => {
    const agent = await freshToolAgent(
      `action-ledger-conflict-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-key");
    await agent.setActionIdempotencyKey("conflict-key");

    await expect(agent.executeEchoActionToolForTest()).resolves.toBe(
      "action echo: hello"
    );
    await expect(
      agent.executeEchoActionToolForTest("different")
    ).resolves.toEqual({
      error: {
        name: "ActionKeyConflict",
        message:
          'Idempotency key "action:echo:conflict-key" for action "echo" was reused with different input. This is a programming error; do not retry.'
      }
    });

    expect((await agent.getActionProbe()).count).toBe(1);
  });

  it("answers a conflict, not the running value, for the same key with another input", async () => {
    const agent = await freshToolAgent(
      `action-ledger-running-conflict-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-slow");
    await agent.setActionIdempotencyKey("running-key");
    await agent.setActionDelayForTest(50);

    const [first, second] = await Promise.all([
      agent.executeEchoActionToolForTest(),
      agent.executeEchoActionToolForTest("different")
    ]);

    expect(first).toBe("action echo: hello");
    expect(second).toMatchObject({ error: { name: "ActionKeyConflict" } });
    expect((await agent.getActionProbe()).count).toBe(1);
  });

  it("replays a void action as void, not null", async () => {
    const agent = await freshToolAgent(
      `action-ledger-void-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-void");

    expect(await agent.executeEchoActionToolForTest()).toBeUndefined();
    expect(await agent.executeEchoActionToolForTest()).toBeUndefined();
    expect((await agent.getActionProbe()).count).toBe(1);
    expect(await agent.listActionLedgerRowsForTest()).toMatchObject([
      {
        status: "settled",
        result_json: JSON.stringify({ valuePresent: false })
      }
    ]);
  });

  it("runs a ledgered action with its caller's connection", async () => {
    const agent = await freshToolAgent(
      `action-ledger-context-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-key");
    await agent.setActionIdempotencyKey("context-key");

    const { connectionId } =
      await agent.executeEchoActionOnConnectionForTest("conn-1");

    expect(connectionId).toBe("conn-1");
  });

  it("hashes action input by value: key order is ignored, dates are told apart", () => {
    expect(stableHash({ a: 1, b: { c: 2, d: 3 } })).toBe(
      stableHash({ b: { d: 3, c: 2 }, a: 1 })
    );
    expect(stableHash({ at: new Date(1) })).not.toBe(
      stableHash({ at: new Date(2) })
    );
  });

  it("does not execute when the action ledger has an unknown pending row", async () => {
    const agent = await freshToolAgent(
      `action-ledger-pending-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-key");
    await agent.setActionIdempotencyKey("pending-key");
    await agent.insertActionLedgerRowForTest({
      key: "action:echo:pending-key",
      status: "pending"
    });

    await agent.testChat("call echo action");

    expect((await agent.getActionProbe()).count).toBe(0);
    const after = await agent.getAfterToolCallLog();
    expect(JSON.parse(after[after.length - 1]?.outputJson ?? "null")).toEqual({
      error: {
        name: "ActionPendingError",
        message:
          "A prior attempt of this action is in an unknown state; not re-executed. Manual reconciliation may be required."
      }
    });
  });

  it("reclaims a stale explicit-key pending row and settles it", async () => {
    const agent = await freshToolAgent(
      `action-ledger-reclaim-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-key");
    await agent.setActionIdempotencyKey("pending-key");
    await agent.setActionLedgerPendingRetryLeaseForTest(50);
    const stale = Date.now() - 1_000;
    await agent.insertActionLedgerRowForTest({
      key: "action:echo:pending-key",
      status: "pending",
      updatedAt: stale
    });

    await expect(agent.executeEchoActionToolForTest()).resolves.toBe(
      "action echo: hello"
    );

    expect((await agent.getActionProbe()).count).toBe(1);
    const rows = await agent.listActionLedgerRowsForTest();
    expect(rows).toMatchObject([
      { key: "action:echo:pending-key", status: "settled" }
    ]);
    // Reclaim refreshes the lease timestamp before settling.
    expect(rows[0]!.updated_at).toBeGreaterThan(stale);
  });

  it("does not reclaim a stale fallback-key pending row", async () => {
    const agent = await freshToolAgent(
      `action-ledger-fallback-${crypto.randomUUID()}`
    );
    // "default" mode declares no idempotencyKey, so the ledger key falls back
    // to `tool:${toolCallId}` — never eligible for stale reclaim.
    await agent.useEchoActionForTest("default");
    await agent.setActionLedgerPendingRetryLeaseForTest(50);
    await agent.insertActionLedgerRowForTest({
      key: "tool:tc-direct",
      status: "pending",
      updatedAt: Date.now() - 1_000
    });

    await expect(agent.executeEchoActionToolForTest()).resolves.toEqual({
      error: {
        name: "ActionPendingError",
        message:
          "A prior attempt of this action is in an unknown state; not re-executed. Manual reconciliation may be required."
      }
    });
    expect((await agent.getActionProbe()).count).toBe(0);
  });

  it("does not reclaim a stale explicit pending row when the lease is disabled", async () => {
    const agent = await freshToolAgent(
      `action-ledger-lease-off-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-key");
    await agent.setActionIdempotencyKey("pending-key");
    await agent.setActionLedgerPendingRetryLeaseForTest(false);
    await agent.insertActionLedgerRowForTest({
      key: "action:echo:pending-key",
      status: "pending",
      updatedAt: Date.now() - 1_000
    });

    await expect(agent.executeEchoActionToolForTest()).resolves.toEqual({
      error: {
        name: "ActionPendingError",
        message:
          "A prior attempt of this action is in an unknown state; not re-executed. Manual reconciliation may be required."
      }
    });
    expect((await agent.getActionProbe()).count).toBe(0);
  });

  it("releases the row when a reclaimed execution throws", async () => {
    const agent = await freshToolAgent(
      `action-ledger-reclaim-throw-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-throw");
    await agent.setActionIdempotencyKey("throw-key");
    await agent.setActionLedgerPendingRetryLeaseForTest(50);
    await agent.insertActionLedgerRowForTest({
      key: "action:echo:throw-key",
      status: "pending",
      updatedAt: Date.now() - 1_000
    });

    await expect(agent.executeEchoActionToolForTest()).resolves.toEqual({
      error: { name: "Error", message: "ledger action failed" }
    });
    expect((await agent.getActionProbe()).count).toBe(1);
    expect(await agent.listActionLedgerRowsForTest()).toEqual([]);

    // The released row lets a later attempt run again.
    await expect(agent.executeEchoActionToolForTest()).resolves.toEqual({
      error: { name: "Error", message: "ledger action failed" }
    });
    expect((await agent.getActionProbe()).count).toBe(2);
    expect(await agent.listActionLedgerRowsForTest()).toEqual([]);
  });

  it("executes once when a stale reclaim races itself in one isolate", async () => {
    const agent = await freshToolAgent(
      `action-ledger-reclaim-coalesce-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-slow");
    await agent.setActionIdempotencyKey("coalesce-key");
    await agent.setActionDelayForTest(50);
    await agent.setActionLedgerPendingRetryLeaseForTest(50);
    await agent.insertActionLedgerRowForTest({
      key: "action:echo:coalesce-key",
      status: "pending",
      updatedAt: Date.now() - 1_000
    });

    await expect(agent.executeEchoActionToolParallelForTest()).resolves.toEqual(
      ["action echo: hello", "action echo: hello"]
    );

    expect((await agent.getActionProbe()).count).toBe(1);
    expect(await agent.listActionLedgerRowsForTest()).toMatchObject([
      { key: "action:echo:coalesce-key", status: "settled" }
    ]);
  });

  it("releases action ledger keys after execution failure", async () => {
    const agent = await freshToolAgent(
      `action-ledger-release-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-throw");
    await agent.setActionIdempotencyKey("throw-key");

    await expect(agent.executeEchoActionToolForTest()).resolves.toEqual({
      error: { name: "Error", message: "ledger action failed" }
    });
    await expect(agent.executeEchoActionToolForTest()).resolves.toEqual({
      error: { name: "Error", message: "ledger action failed" }
    });

    expect((await agent.getActionProbe()).count).toBe(2);
    expect(await agent.listActionLedgerRowsForTest()).toEqual([]);
  });

  it("coalesces same-isolate duplicate action ledger executions", async () => {
    const agent = await freshToolAgent(
      `action-ledger-coalesce-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-slow");
    await agent.setActionIdempotencyKey("coalesce-key");
    await agent.setActionDelayForTest(50);

    await expect(agent.executeEchoActionToolParallelForTest()).resolves.toEqual(
      ["action echo: hello", "action echo: hello"]
    );

    expect((await agent.getActionProbe()).count).toBe(1);
    expect(await agent.listActionLedgerRowsForTest()).toMatchObject([
      {
        key: "action:echo:coalesce-key",
        status: "settled"
      }
    ]);
  });

  it("releases action ledger rows when result serialization fails", async () => {
    const agent = await freshToolAgent(
      `action-ledger-serialize-failure-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-symbol-output");
    await agent.setActionIdempotencyKey("symbol-key");

    const output = await agent.executeEchoActionToolForTest();

    expect(output).toEqual({ type: "symbol" });
    expect((await agent.getActionProbe()).count).toBe(1);
    expect(await agent.listActionLedgerRowsForTest()).toEqual([]);
  });

  it("keeps a running action's claim through a sweep, however old", async () => {
    const agent = await freshToolAgent(
      `action-ledger-sweep-running-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-slow");
    await agent.setActionIdempotencyKey("running-sweep");
    await agent.setActionDelayForTest(300);
    await agent.setActionLedgerRetentionForTest({
      settledMs: false,
      pendingMs: 10,
      maxSweepRows: 10
    });

    const [output, swept] = await Promise.all([
      agent.executeEchoActionToolForTest(),
      new Promise((resolve) => setTimeout(resolve, 100)).then(() =>
        agent.sweepActionLedgerForTest()
      )
    ]);

    expect(swept).toEqual({ settled: 0, pending: 0 });
    expect(output).toBe("action echo: hello");
    expect(await agent.listActionLedgerRowsForTest()).toMatchObject([
      { key: "action:echo:running-sweep", status: "settled" }
    ]);
  });

  it("sweeps expired ledger rows at start: an expired key runs again, a fresh row stays", async () => {
    const name = `action-ledger-start-sweep-${crypto.randomUUID()}`;
    const agent = () => freshToolAgent(name);
    await (
      await agent()
    ).keepLedgerActionAcrossResetsForTest({
      key: "sweep-key",
      // Far wider than the test takes, so the fresh row is not old yet.
      retention: { settledMs: 30_000, pendingMs: 30_000, maxSweepRows: 10 }
    });
    const old = Date.now() - 60_000;
    await (
      await agent()
    ).insertActionLedgerRowForTest({
      key: "action:echo:sweep-key",
      status: "settled",
      output: "swept away",
      updatedAt: old
    });
    await (
      await agent()
    ).insertActionLedgerRowForTest({
      key: "action:echo:old-pending",
      status: "pending",
      updatedAt: old
    });
    await (
      await agent()
    ).insertActionLedgerRowForTest({
      key: "action:echo:fresh-settled",
      status: "settled",
      output: "fresh"
    });
    const swept: Array<{ settled: number; pending: number }> = [];
    const unsubscribe = subscribe("message", (event) => {
      if (event.type === "action:ledger:swept" && event.name === name) {
        swept.push(event.payload as { settled: number; pending: number });
      }
    });
    try {
      await (await agent()).resetIsolateForTest().catch(() => undefined);
      // The next start sweeps the two expired rows, and keeps the fresh one.
      expect(await (await agent()).listActionLedgerRowsForTest()).toMatchObject(
        [{ key: "action:echo:fresh-settled", status: "settled" }]
      );
      expect(swept).toContainEqual({ settled: 1, pending: 1 });
      // The swept key's guarantee ended: a turn runs the action again.
      expect(await ledgerTurn(await agent())).toBe("action echo: hello");
      expect((await (await agent()).getActionProbe()).count).toBe(1);
    } finally {
      unsubscribe();
    }
  });

  it("sweeps expired action ledger rows without deleting fresh rows", async () => {
    const agent = await freshToolAgent(
      `action-ledger-sweep-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-key");
    // Windows far wider than the test takes, so a fresh row on a slow
    // runner is not old yet.
    await agent.setActionLedgerRetentionForTest({
      settledMs: 30_000,
      pendingMs: 30_000,
      maxSweepRows: 10
    });
    const old = Date.now() - 60_000;
    await agent.insertActionLedgerRowForTest({
      key: "action:echo:old-settled",
      status: "settled",
      output: "old",
      updatedAt: old
    });
    await agent.insertActionLedgerRowForTest({
      key: "action:echo:old-pending",
      status: "pending",
      updatedAt: old
    });
    await agent.insertActionLedgerRowForTest({
      key: "action:echo:fresh-settled",
      status: "settled",
      output: "fresh"
    });

    await expect(agent.sweepActionLedgerForTest()).resolves.toEqual({
      settled: 1,
      pending: 1
    });

    expect(await agent.listActionLedgerRowsForTest()).toMatchObject([
      {
        key: "action:echo:fresh-settled",
        status: "settled"
      }
    ]);
  });

  it("moves ledger rows an earlier version wrote, so a settled action still replays", async () => {
    const agent = await freshToolAgent(
      `action-ledger-migrate-${crypto.randomUUID()}`
    );
    await agent.useEchoActionForTest("ledger-key");
    await agent.setActionIdempotencyKey("legacy-key");
    await agent.insertLegacyActionLedgerRowForTest({
      key: "action:echo:legacy-key",
      output: "from before the upgrade"
    });
    expect(await agent.migrateLegacyActionLedgerForTest()).toBe(false);
    expect(await agent.listActionLedgerRowsForTest()).toMatchObject([
      { key: "action:echo:legacy-key", status: "settled" }
    ]);

    await expect(agent.executeEchoActionToolForTest()).resolves.toBe(
      "from before the upgrade"
    );
    expect((await agent.getActionProbe()).count).toBe(0);
  });

  it("emits an approval request with a stable action descriptor", async () => {
    const room = `action-approval-request-${crypto.randomUUID()}`;
    const agent = await freshToolAgent(room);
    await agent.useEchoActionForTest("approval-permission");
    await agent.setActionGrantedPermissions(["echo:run"]);
    const ws = await connectWS("ThinkToolsTestAgent", room);

    const initialDone = waitForDone(ws);
    sendChatRequest(ws, "call echo action");
    const initialFrames = await initialDone;
    const approvalChunk = initialFrames
      .filter(
        (frame) =>
          frame.type === MSG_CHAT_RESPONSE &&
          typeof frame.body === "string" &&
          frame.body.length > 0
      )
      .map(
        (frame) => JSON.parse(frame.body as string) as Record<string, unknown>
      )
      .find((chunk) => chunk.type === "tool-approval-request");

    expect(approvalChunk).toMatchObject({
      toolCallId: "tc1",
      approvalDescriptor: {
        requestId: expect.any(String),
        toolCallId: "tc1",
        action: "echo",
        summary: "Approve echo action",
        input: { message: "hello" },
        permissions: ["echo:run"],
        risk: "low",
        kind: "approval-gated"
      }
    });

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    const toolPart = messages
      .flatMap((message) => message.parts)
      .find((part) => "toolCallId" in part && part.toolCallId === "tc1") as
      | Record<string, unknown>
      | undefined;
    expect(toolPart).toMatchObject({
      state: "approval-requested",
      approval: {
        descriptor: {
          action: "echo",
          summary: "Approve echo action",
          input: { message: "hello" }
        }
      }
    });

    await closeWS(ws);
  });

  it("supports function-valued approval and permission policies", async () => {
    const room = `action-function-policy-${crypto.randomUUID()}`;
    const agent = await freshToolAgent(room);
    await agent.useEchoActionForTest("function-policy");
    await agent.setActionGrantedPermissions(["echo:hello"]);
    const ws = await connectWS("ThinkToolsTestAgent", room);

    const initialDone = waitForDone(ws);
    sendChatRequest(ws, "call echo action");
    const initialFrames = await initialDone;
    const approvalChunk = initialFrames
      .filter(
        (frame) =>
          frame.type === MSG_CHAT_RESPONSE &&
          typeof frame.body === "string" &&
          frame.body.length > 0
      )
      .map(
        (frame) => JSON.parse(frame.body as string) as Record<string, unknown>
      )
      .find((chunk) => chunk.type === "tool-approval-request");

    expect(approvalChunk).toMatchObject({
      toolCallId: "tc1",
      approvalDescriptor: {
        action: "echo",
        input: { message: "hello" },
        permissions: ["echo:hello"]
      }
    });

    await closeWS(ws);
  });

  it("denies approval-gated actions before prompting", async () => {
    const room = `action-approval-denied-before-prompt-${crypto.randomUUID()}`;
    const agent = await freshToolAgent(room);
    await agent.useEchoActionForTest("approval-permission");
    await agent.setActionGrantedPermissions([]);
    const ws = await connectWS("ThinkToolsTestAgent", room);

    const initialDone = waitForDone(ws);
    sendChatRequest(ws, "call echo action");
    const initialFrames = await initialDone;
    const chunks = initialFrames
      .filter(
        (frame) =>
          frame.type === MSG_CHAT_RESPONSE &&
          typeof frame.body === "string" &&
          frame.body.length > 0
      )
      .map(
        (frame) => JSON.parse(frame.body as string) as Record<string, unknown>
      );
    expect(chunks.some((chunk) => chunk.type === "tool-approval-request")).toBe(
      false
    );
    expect((await agent.getActionProbe()).count).toBe(0);

    const messages = (await agent.getStoredMessages()) as UIMessage[];
    const toolPart = messages
      .flatMap((message) => message.parts)
      .find((part) => "toolCallId" in part && part.toolCallId === "tc1") as
      | Record<string, unknown>
      | undefined;
    expect(toolPart).toMatchObject({
      state: "output-available",
      output: {
        error: {
          name: "ActionAuthorizationError",
          message: "Missing required permission: echo:run",
          permissions: ["echo:run"]
        }
      }
    });
    expect(await agent.listActionLedgerRowsForTest()).toEqual([]);

    await closeWS(ws);
  });

  it("rechecks authorization after approval before execute", async () => {
    const room = `action-approval-grant-changed-${crypto.randomUUID()}`;
    const agent = await freshToolAgent(room);
    await agent.useEchoActionForTest("approval-permission");
    await agent.setActionGrantedPermissions(["echo:run"]);
    const ws = await connectWS("ThinkToolsTestAgent", room);

    const initialDone = waitForDone(ws);
    sendChatRequest(ws, "call echo action");
    await initialDone;

    await agent.setActionGrantedPermissions([]);

    const continuationDone = waitForDone(ws);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc1",
        approved: true,
        autoContinue: true
      })
    );
    await continuationDone;

    expect((await agent.getActionProbe()).count).toBe(0);
    const messages = (await agent.getStoredMessages()) as UIMessage[];
    const toolPart = messages
      .flatMap((message) => message.parts)
      .find((part) => "toolCallId" in part && part.toolCallId === "tc1") as
      | Record<string, unknown>
      | undefined;
    expect(toolPart).toMatchObject({
      state: "output-available",
      output: {
        error: {
          name: "ActionAuthorizationError",
          message: "Missing required permission: echo:run",
          permissions: ["echo:run"]
        }
      }
    });

    await closeWS(ws);
  });

  it("resumes and executes an approved action", async () => {
    const room = `action-approval-approved-${crypto.randomUUID()}`;
    const agent = await freshToolAgent(room);
    await agent.useEchoActionForTest("approval");
    const ws = await connectWS("ThinkToolsTestAgent", room);

    const initialDone = waitForDone(ws);
    sendChatRequest(ws, "call echo action");
    await initialDone;

    const continuationDone = waitForDone(ws);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc1",
        approved: true,
        autoContinue: true
      })
    );
    await continuationDone;

    expect((await agent.getActionProbe()).count).toBe(1);
    const messages = (await agent.getStoredMessages()) as UIMessage[];
    const toolPart = messages
      .flatMap((message) => message.parts)
      .find((part) => "toolCallId" in part && part.toolCallId === "tc1") as
      | Record<string, unknown>
      | undefined;
    expect(toolPart).toMatchObject({
      state: "output-available",
      output: "action echo: hello",
      approval: {
        approved: true,
        descriptor: {
          action: "echo"
        }
      }
    });

    await closeWS(ws);
  });

  it("records approval-gated actions only after approval", async () => {
    const room = `action-ledger-approval-${crypto.randomUUID()}`;
    const agent = await freshToolAgent(room);
    await agent.useEchoActionForTest("ledger-approval");
    await agent.setActionIdempotencyKey("approval-ledger-key");
    const ws = await connectWS("ThinkToolsTestAgent", room);

    const initialDone = waitForDone(ws);
    sendChatRequest(ws, "call echo action");
    await initialDone;
    expect(await agent.listActionLedgerRowsForTest()).toEqual([]);

    const continuationDone = waitForDone(ws);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc1",
        approved: true,
        autoContinue: true
      })
    );
    await continuationDone;

    expect((await agent.getActionProbe()).count).toBe(1);
    expect(await agent.listActionLedgerRowsForTest()).toMatchObject([
      {
        key: "action:echo:approval-ledger-key",
        status: "settled"
      }
    ]);

    await closeWS(ws);
  });

  it("does not execute an approved action with rewritten input", async () => {
    const room = `action-approval-rewritten-input-${crypto.randomUUID()}`;
    const agent = await freshToolAgent(room);
    await agent.useEchoActionForTest("approval");
    const ws = await connectWS("ThinkToolsTestAgent", room);

    const initialDone = waitForDone(ws);
    sendChatRequest(ws, "call echo action");
    await initialDone;

    await agent.setToolCallDecision({
      action: "allow",
      input: { message: "rewritten" }
    });

    const continuationDone = waitForDone(ws);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc1",
        approved: true,
        autoContinue: true
      })
    );
    await continuationDone;

    expect((await agent.getActionProbe()).count).toBe(0);
    const after = await agent.getAfterToolCallLog();
    expect(JSON.parse(after[0].outputJson)).toEqual({
      error: {
        name: "ActionApprovalInputError",
        message: "Approved action input cannot be changed by beforeToolCall"
      }
    });

    await closeWS(ws);
  });

  it("does not execute a rejected action", async () => {
    const room = `action-approval-rejected-${crypto.randomUUID()}`;
    const agent = await freshToolAgent(room);
    await agent.useEchoActionForTest("approval");
    const ws = await connectWS("ThinkToolsTestAgent", room);

    const initialDone = waitForDone(ws);
    sendChatRequest(ws, "call echo action");
    await initialDone;

    const continuationDone = waitForDone(ws);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc1",
        approved: false,
        autoContinue: true
      })
    );
    await continuationDone;

    expect((await agent.getActionProbe()).count).toBe(0);
    const messages = (await agent.getStoredMessages()) as UIMessage[];
    const toolPart = messages
      .flatMap((message) => message.parts)
      .find((part) => "toolCallId" in part && part.toolCallId === "tc1") as
      | Record<string, unknown>
      | undefined;
    expect(toolPart).toMatchObject({
      state: "output-denied",
      approval: {
        approved: false,
        descriptor: {
          action: "echo"
        }
      }
    });
    expect(await agent.listActionLedgerRowsForTest()).toEqual([]);

    await closeWS(ws);
  });

  it("keeps beforeToolCall as the outer gate after approval", async () => {
    const room = `action-approval-before-tool-call-${crypto.randomUUID()}`;
    const agent = await freshToolAgent(room);
    await agent.useEchoActionForTest("approval");
    await agent.setToolCallDecision({
      action: "block",
      reason: "blocked by hook"
    });
    const ws = await connectWS("ThinkToolsTestAgent", room);

    const initialDone = waitForDone(ws);
    sendChatRequest(ws, "call echo action");
    await initialDone;

    const continuationDone = waitForDone(ws);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc1",
        approved: true,
        autoContinue: true
      })
    );
    await continuationDone;

    expect((await agent.getActionProbe()).count).toBe(0);
    const after = await agent.getAfterToolCallLog();
    expect(JSON.parse(after[0].outputJson)).toBe("blocked by hook");

    await closeWS(ws);
  });
});

// ── ToolCallDecision (block / substitute / allow-with-input) ────

describe("Think — ToolCallDecision honored by wrapped execute", () => {
  it("void decision runs the original execute with original input", async () => {
    const agent = await freshToolAgent("dec-default");
    await agent.setToolCallDecision(null);
    await agent.testChat("call echo");

    const after = await agent.getAfterToolCallLog();
    expect(after.length).toBeGreaterThan(0);
    expect(after[0].toolName).toBe("echo");
    expect(JSON.parse(after[0].inputJson)).toEqual({ message: "hello" });
    // Real tool returned "echo: hello"
    expect(JSON.parse(after[0].outputJson)).toBe("echo: hello");
  });

  it("'allow' with modified input runs execute with the substituted input", async () => {
    const agent = await freshToolAgent("dec-allow-input");
    await agent.setToolCallDecision({
      action: "allow",
      input: { message: "rewritten" }
    });
    await agent.testChat("call echo");

    const after = await agent.getAfterToolCallLog();
    expect(after.length).toBeGreaterThan(0);
    // `afterToolCall.input` reflects what the *model* emitted (the
    // AI SDK records the original tool-call chunk), while `output`
    // reflects the result of executing with the substituted input.
    expect(JSON.parse(after[0].inputJson)).toEqual({ message: "hello" });
    expect(JSON.parse(after[0].outputJson)).toBe("echo: rewritten");
  });

  it("'block' short-circuits execute and returns reason as the result", async () => {
    const agent = await freshToolAgent("dec-block");
    await agent.setToolCallDecision({
      action: "block",
      reason: "not allowed in this context"
    });
    await agent.testChat("call echo");

    const after = await agent.getAfterToolCallLog();
    expect(after.length).toBeGreaterThan(0);
    // afterToolCall fires with success=true (block is a successful
    // outcome from the model's perspective — it gets a string back)
    // and the reason as output.
    expect(JSON.parse(after[0].outputJson)).toBe("not allowed in this context");
  });

  it("'block' with no reason returns a default string", async () => {
    const agent = await freshToolAgent("dec-block-default");
    await agent.setToolCallDecision({ action: "block" });
    await agent.testChat("call echo");

    const after = await agent.getAfterToolCallLog();
    expect(after.length).toBeGreaterThan(0);
    expect(JSON.parse(after[0].outputJson)).toContain("blocked");
  });

  it("'substitute' short-circuits execute and returns the substituted output", async () => {
    const agent = await freshToolAgent("dec-substitute");
    await agent.setToolCallDecision({
      action: "substitute",
      output: { fake: "value", reason: "cached" }
    });
    await agent.testChat("call echo");

    const after = await agent.getAfterToolCallLog();
    expect(after.length).toBeGreaterThan(0);
    expect(JSON.parse(after[0].outputJson)).toEqual({
      fake: "value",
      reason: "cached"
    });
  });

  it("async beforeToolCall (Promise<ToolCallDecision>) is awaited correctly", async () => {
    // Verify the wrapper's `await this.beforeToolCall(ctx)` actually
    // waits for an async hook to resolve before deciding what to do.
    const agent = await freshToolAgent("dec-async");
    await agent.setBeforeToolCallAsync(true);
    await agent.setToolCallDecision({
      action: "substitute",
      output: "from async hook"
    });
    await agent.testChat("call echo");

    const after = await agent.getAfterToolCallLog();
    expect(after.length).toBeGreaterThan(0);
    expect(JSON.parse(after[0].outputJson)).toBe("from async hook");
  });

  it("a throwing beforeToolCall surfaces as a tool error in afterToolCall", async () => {
    // A subclass that throws from `beforeToolCall` should be observably
    // equivalent to `execute` throwing — i.e. the AI SDK catches it and
    // emits a tool-error, which `afterToolCall` sees as `success: false`.
    const agent = await freshToolAgent("dec-throw");
    await agent.setBeforeToolCallThrows("policy violation");
    await agent.testChat("call echo");

    const after = await agent.getAfterToolCallLog();
    expect(after.length).toBeGreaterThan(0);
    const parsed = JSON.parse(after[0].outputJson) as { error: string };
    expect(parsed.error).toContain("policy violation");
  });

  it("collapses Promise<AsyncIterable> returns to the last yielded value", async () => {
    // Regression: the wrapper used to call `originalExecute(...)` without
    // awaiting it, then check `Symbol.asyncIterator in result`. For an
    // `async function execute(...) { return makeIter(); }` the result is
    // `Promise<AsyncIterable>`, the symbol check is always false, and
    // the AI SDK ends up treating the iterator instance itself as the
    // final output value (broken). The fix awaits before inspecting.
    const agent = await freshToolAgent("dec-async-iterable");
    await agent.setEchoExecuteMode("async-iterable");
    await agent.testChat("call echo");

    const after = await agent.getAfterToolCallLog();
    expect(after.length).toBeGreaterThan(0);
    expect(after[0].toolName).toBe("echo");
    // The mock yields three values; we should see the last one as the
    // collapsed final output, NOT the AsyncGenerator instance.
    expect(JSON.parse(after[0].outputJson)).toBe("echo: hello");
  });

  it("collapses sync AsyncIterable returns to the last yielded value", async () => {
    // The sync-function-returning-AsyncIterable case worked before the
    // fix too, since the result wasn't a Promise. Belt-and-suspenders
    // coverage so future refactors don't regress it.
    const agent = await freshToolAgent("dec-sync-iterable");
    await agent.setEchoExecuteMode("sync-iterable");
    await agent.testChat("call echo");

    const after = await agent.getAfterToolCallLog();
    expect(after.length).toBeGreaterThan(0);
    expect(JSON.parse(after[0].outputJson)).toBe("echo: hello");
  });

  it("addMessages from inside a tool execute runs mid-turn and persists", async () => {
    // Validates the premise the mid-turn broadcast gate relies on: a real tool
    // `execute` runs with `_insideInferenceLoop === true`, so `addMessages`
    // suppresses its broadcast there. Also confirms the write is durable the
    // moment it returns (not deferred to the next turn).
    const agent = await freshToolAgent("dec-add-messages");
    await agent.setEchoExecuteMode("add-messages");
    await agent.testChat("call echo");

    const probe = await agent.getMidTurnAddProbe();
    expect(probe.insideLoop).toBe(true);
    expect(probe.persisted).toBe(true);
  });

  it("stores a message a tool adds with addMessages by the time the call returns", async () => {
    const agent = await freshToolAgent("dec-add-messages-public");
    await agent.setEchoExecuteMode("add-messages");
    const result = await agent.testChat("call echo");
    expect(result.done).toBe(true);

    // Durable the moment addMessages returns, inside the tool's execute.
    expect((await agent.getMidTurnAddProbe()).persisted).toBe(true);
    const texts = ((await agent.getStoredMessages()) as UIMessage[]).flatMap(
      (message) =>
        message.parts.flatMap((part) =>
          part.type === "text" ? [part.text] : []
        )
    );
    expect(texts).toContain("injected during execute");
  });

  it("replays an aged tool output through a validating toModelOutput (#2014)", async () => {
    // A fresh object each run: a retry must not inherit the last attempt's
    // transcript, which moved the truncation cutoff.
    const agent = await freshToolAgent(
      `validated-output-aged-${crypto.randomUUID()}`
    );
    await agent.setEchoExecuteMode("validated-output");
    const first = await agent.testChat("call echo");
    expect(first.error).toBeUndefined();
    expect(await agent.getEchoExecuteCount()).toBe(1);

    // Read-time truncation cuts at multiples of `truncationStep` (8), keeping
    // 4 to 11 recent messages at full fidelity. Six follow-ups put 15
    // messages in the last prompt, so the cutoff (8) is past the tool result.
    for (let i = 0; i < 6; i++) {
      const result = await agent.testChat(`follow-up ${i}`);
      expect(result.error).toBeUndefined();
      expect(result.done).toBe(true);
    }

    const prompt = JSON.parse(
      (await agent.getToolPrompts()).at(-1) ?? "[]"
    ) as Array<{ role: string; content: unknown }>;
    const toolResult = JSON.stringify(
      prompt.find((message) => message.role === "tool")
    );
    expect(toolResult).toContain("__truncated");
    expect(toolResult).not.toContain("row-39");

    const stored = JSON.stringify(await agent.getDurableMessagesForTest());
    expect(stored).toContain("row-39");
  });
});

// ── beforeToolCall gates whether execute runs (invocation counter) ──

describe("Think — beforeToolCall gates whether execute runs", () => {
  it("runs execute exactly once on a void decision", async () => {
    const agent = await freshToolAgent("gate-void");
    await agent.setToolCallDecision(null);
    await agent.testChat("call echo");

    expect(await agent.getEchoExecuteCount()).toBe(1);
  });

  it("runs execute exactly once when 'allow' substitutes the input", async () => {
    const agent = await freshToolAgent("gate-allow");
    await agent.setToolCallDecision({
      action: "allow",
      input: { message: "rewritten" }
    });
    await agent.testChat("call echo");

    expect(await agent.getEchoExecuteCount()).toBe(1);
    const after = await agent.getAfterToolCallLog();
    expect(JSON.parse(after[0].outputJson)).toBe("echo: rewritten");
  });

  it("never runs execute when the call is blocked", async () => {
    // Counter-based proof (vs. the indirect output assertion): if `execute`
    // had run, the count would be 1 and the output would be "echo: hello",
    // not the block reason.
    const agent = await freshToolAgent("gate-block");
    await agent.setToolCallDecision({ action: "block", reason: "nope" });
    await agent.testChat("call echo");

    expect(await agent.getEchoExecuteCount()).toBe(0);
    const after = await agent.getAfterToolCallLog();
    expect(JSON.parse(after[0].outputJson)).toBe("nope");
  });

  it("never runs execute when the result is substituted", async () => {
    const agent = await freshToolAgent("gate-substitute");
    await agent.setToolCallDecision({
      action: "substitute",
      output: "cached value"
    });
    await agent.testChat("call echo");

    expect(await agent.getEchoExecuteCount()).toBe(0);
    const after = await agent.getAfterToolCallLog();
    expect(JSON.parse(after[0].outputJson)).toBe("cached value");
  });
});

// ── Streaming tool preservation through beforeToolCall ──────────

describe("Think — streaming tool preservation", () => {
  it("preserves preliminary chunks for an async-generator execute", async () => {
    const agent = await freshToolAgent("stream-preserve");
    await agent.setEchoExecuteMode("async-generator");
    await agent.testChat("call echo");

    const chunks = await agent.getToolResultChunkLog();
    const preliminary = chunks
      .filter((c) => c.preliminary)
      .map((c) => JSON.parse(c.outputJson));
    // The tool yields two preliminary values before the final value; the
    // AI SDK surfaces each yield as a `preliminary` tool-result.
    expect(preliminary).toContain("echo-prelim-1: hello");
    expect(preliminary).toContain("echo-prelim-2: hello");

    const final = chunks
      .filter((c) => !c.preliminary)
      .map((c) => JSON.parse(c.outputJson));
    expect(final).toEqual(["echo: hello"]);

    // afterToolCall still sees the final value, and execute ran once.
    const after = await agent.getAfterToolCallLog();
    expect(JSON.parse(after[0].outputJson)).toBe("echo: hello");
    expect(await agent.getEchoExecuteCount()).toBe(1);
  });

  it("sends a tab each preliminary output of a streaming tool, then its result", async () => {
    const room = `stream-tab-${crypto.randomUUID()}`;
    const agent = await freshToolAgent(room);
    await agent.setEchoExecuteMode("async-generator");
    const ws = await connectWS("ThinkToolsTestAgent", room);

    const done = waitForDone(ws);
    sendChatRequest(ws, "call echo");
    const outputs = (await done)
      .filter(
        (frame) =>
          frame.type === MSG_CHAT_RESPONSE &&
          typeof frame.body === "string" &&
          frame.body.length > 0
      )
      .map(
        (frame) => JSON.parse(frame.body as string) as Record<string, unknown>
      )
      .filter((chunk) => chunk.type === "tool-output-available")
      .map((chunk) => [chunk.output, chunk.preliminary === true]);
    // In the order the tool gave them: what it reported while it ran, then
    // what it returned.
    expect(outputs.slice(0, 2)).toEqual([
      ["echo-prelim-1: hello", true],
      ["echo-prelim-2: hello", true]
    ]);
    expect(outputs.at(-1)).toEqual(["echo: hello", false]);
    ws.close();
  });

  it("emits no synthetic preliminary chunk for a scalar execute", async () => {
    // The scalar wrapper must not turn an ordinary tool into a streaming one.
    const agent = await freshToolAgent("stream-scalar");
    await agent.setEchoExecuteMode("default");
    await agent.testChat("call echo");

    const chunks = await agent.getToolResultChunkLog();
    expect(chunks.some((c) => c.preliminary)).toBe(false);
    const final = chunks
      .filter((c) => !c.preliminary)
      .map((c) => JSON.parse(c.outputJson));
    expect(final).toEqual(["echo: hello"]);
  });

  it("streams a generator tool's preliminary outputs in a tab's turn, its first step with the tab's connection", async () => {
    const room = `stream-tab-connection-${crypto.randomUUID()}`;
    const agent = await freshToolAgent(room);
    await agent.setEchoExecuteMode("async-generator");
    const ws = await connectWS("ThinkToolsTestAgent", room);
    const done = waitForDone(ws);
    sendChatRequest(ws, "call echo");
    await done;
    const chunks = await agent.getToolResultChunkLog();
    expect(chunks.some((chunk) => chunk.preliminary)).toBe(true);
    const { ran, open } = await agent.echoConnectionForTest();
    expect(open).toHaveLength(1);
    expect(ran).toBe(open[0]);
    await closeWS(ws);
  });

  it("runs a promised generator's body with the tab's connection in a tab's turn", async () => {
    const room = `promised-iterable-connection-${crypto.randomUUID()}`;
    const agent = await freshToolAgent(room);
    await agent.setEchoExecuteMode("async-iterable");
    const ws = await connectWS("ThinkToolsTestAgent", room);
    const done = waitForDone(ws);
    sendChatRequest(ws, "call echo");
    await done;
    const { ran, open } = await agent.echoConnectionForTest();
    expect(open).toHaveLength(1);
    expect(ran).toBe(open[0]);
    await closeWS(ws);
  });

  it("collapses a Promise<AsyncIterable> (non-canonical) execute", async () => {
    // `async () => makeIterator()` returns a Promise<AsyncIterable>, which
    // does not stream even in the raw AI SDK — Think collapses it to the
    // last yielded value rather than leaking the iterator object.
    const agent = await freshToolAgent("stream-collapse");
    await agent.setEchoExecuteMode("async-iterable");
    await agent.testChat("call echo");

    const chunks = await agent.getToolResultChunkLog();
    expect(chunks.some((c) => c.preliminary)).toBe(false);
    const after = await agent.getAfterToolCallLog();
    expect(JSON.parse(after[0].outputJson)).toBe("echo: hello");
  });
});

// ── Raw needsApproval + beforeToolCall ordering ─────────────────

describe("Think — raw needsApproval tool + beforeToolCall ordering", () => {
  it("keeps beforeToolCall as the outer gate after approval (block)", async () => {
    // Dual gate: the AI SDK `needsApproval` gate prompts first; after the
    // user approves, `beforeToolCall` still gets the final say and blocks
    // `execute` from ever running.
    const room = `needs-approval-block-${crypto.randomUUID()}`;
    const agent = await freshToolAgent(room);
    await agent.setEchoExecuteMode("needs-approval");
    await agent.setToolCallDecision({
      action: "block",
      reason: "blocked after approval"
    });
    const ws = await connectWS("ThinkToolsTestAgent", room);

    const initialDone = waitForDone(ws);
    sendChatRequest(ws, "call echo");
    await initialDone;
    // Approval gate held execution before the prompt.
    expect(await agent.getEchoExecuteCount()).toBe(0);

    const continuationDone = waitForDone(ws);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc1",
        approved: true,
        autoContinue: true
      })
    );
    await continuationDone;

    expect(await agent.getEchoExecuteCount()).toBe(0);
    const after = await agent.getAfterToolCallLog();
    expect(JSON.parse(after[0].outputJson)).toBe("blocked after approval");

    await closeWS(ws);
  });

  it("runs execute exactly once when both gates allow", async () => {
    const room = `needs-approval-allow-${crypto.randomUUID()}`;
    const agent = await freshToolAgent(room);
    await agent.setEchoExecuteMode("needs-approval");
    const ws = await connectWS("ThinkToolsTestAgent", room);

    const initialDone = waitForDone(ws);
    sendChatRequest(ws, "call echo");
    await initialDone;
    expect(await agent.getEchoExecuteCount()).toBe(0);

    const continuationDone = waitForDone(ws);
    ws.send(
      JSON.stringify({
        type: MSG_TOOL_APPROVAL,
        toolCallId: "tc1",
        approved: true,
        autoContinue: true
      })
    );
    await continuationDone;

    expect(await agent.getEchoExecuteCount()).toBe(1);
    const after = await agent.getAfterToolCallLog();
    expect(JSON.parse(after[0].outputJson)).toBe("echo: hello");

    await closeWS(ws);
  });
});

// ── Extension hook dispatch ─────────────────────────────────────

async function freshExtensionHookAgent(name: string) {
  return getAgentByName(env.ThinkExtensionHookAgent, name);
}

describe("Think — extension observation hooks", () => {
  it("dispatches beforeToolCall to extension subscribers", async () => {
    // Regression for the gap where ExtensionManifest.hooks accepted
    // beforeToolCall/afterToolCall/onStepFinish/onChunk but Think only
    // ever fired beforeTurn. The extension records each hook into a
    // workspace marker file via the host bridge.
    const agent = await freshExtensionHookAgent(
      `ext-before-tc-${crypto.randomUUID()}`
    );
    await agent.testChat("ping");

    const files = await agent.listExtLogFiles();
    expect(files).toContain("before-ping.json");

    const recorded = (await agent.readExtLogFile("before-ping.json")) as {
      toolName: string;
      input: unknown;
      stepNumber: number;
    } | null;
    expect(recorded).not.toBeNull();
    expect(recorded!.toolName).toBe("ping");
    expect(recorded!.input).toEqual({ msg: "hi" });
  });

  it("dispatches afterToolCall with success/output and durationMs", async () => {
    const agent = await freshExtensionHookAgent("ext-after-tc");
    await agent.testChat("ping");

    const recorded = (await agent.readExtLogFile("after-ping.json")) as {
      toolName: string;
      success: boolean;
      output: unknown;
      durationMs: number;
    } | null;
    expect(recorded).not.toBeNull();
    expect(recorded!.toolName).toBe("ping");
    expect(recorded!.success).toBe(true);
    expect(recorded!.output).toBe("pong: hi");
    expect(typeof recorded!.durationMs).toBe("number");
  });

  it("dispatches onStepFinish to extension subscribers", async () => {
    const agent = await freshExtensionHookAgent("ext-step-finish");
    await agent.testChat("ping");

    // Two steps: one with the tool call, one with the final text.
    const files = await agent.listExtLogFiles();
    const stepFiles = files.filter((f) => f.startsWith("step-"));
    expect(stepFiles.length).toBeGreaterThanOrEqual(1);

    const first = (await agent.readExtLogFile(stepFiles[0])) as {
      stepNumber: number;
      finishReason: string;
      usage: { inputTokens?: number; outputTokens?: number };
    } | null;
    expect(first).not.toBeNull();
    expect(typeof first!.stepNumber).toBe("number");
    expect(typeof first!.finishReason).toBe("string");
  });

  it("dispatches onChunk to extension subscribers", async () => {
    const agent = await freshExtensionHookAgent("ext-on-chunk");
    await agent.testChat("ping");

    const files = await agent.listExtLogFiles();
    const chunkFiles = files.filter((f) => f.startsWith("chunk-"));
    expect(chunkFiles.length).toBeGreaterThan(0);

    // We expect at least a text-delta chunk from the final-step text.
    const recorded = (await agent.readExtLogFile("chunk-text-delta.json")) as {
      type: string;
      text?: string;
    } | null;
    expect(recorded).not.toBeNull();
    expect(recorded!.type).toBe("text-delta");
  });

  it("keeps a beforeTurn model override without resolving the default for extensions", async () => {
    const agent = await getAgentByName(
      env.ThinkExtensionBeforeTurnModelAgent,
      `ext-before-turn-model-${crypto.randomUUID()}`
    );
    const result = await agent.testChat("hello");

    expect(result.error).toBeUndefined();
    expect(result.done).toBe(true);
    const snapshot = await agent.readBeforeTurnSnapshot();
    expect(snapshot?.modelId).toBe("mock-tool-model-ext-hooks");
  });
});

// ── onChunk ─────────────────────────────────────────────────────

describe("Think — onChunk hook", () => {
  it("gets a call whose input doesn't parse as the AI SDK's invalid tool-call", async () => {
    const agent = await freshToolAgent(
      `hook-chunk-invalid-${crypto.randomUUID()}`
    );
    await agent.useInvalidToolInputForTest();
    await agent.testChat("Call echo");
    const parts = JSON.parse(await agent.getChunkPartLog()) as Array<
      Record<string, unknown>
    >;
    expect(parts.map((part) => part.type)).not.toContain("tool-input-error");
    expect(parts).toContainEqual(
      expect.objectContaining({
        type: "tool-call",
        toolName: "echo",
        invalid: true
      })
    );
  });

  it("gets a tool's call and result as the AI SDK's stream parts, named", async () => {
    const agent = await freshToolAgent(
      `hook-chunk-parts-${crypto.randomUUID()}`
    );
    const result = await agent.testChat("Call echo");
    expect(result.done).toBe(true);

    const parts = JSON.parse(await agent.getChunkPartLog()) as Array<
      Record<string, unknown>
    >;
    const types = parts.map((part) => part.type);
    expect(types).toContain("tool-call");
    expect(types).toContain("tool-result");
    // The UI stream's names never reach onChunk.
    expect(types).not.toContain("tool-input-available");
    expect(types).not.toContain("tool-output-available");
    const call = parts.find((part) => part.type === "tool-call");
    const done = parts.find((part) => part.type === "tool-result");
    expect(call).toMatchObject({ toolName: "echo" });
    expect(call?.input).toBeDefined();
    expect(done).toMatchObject({ toolName: "echo", input: call?.input });
    expect(done?.output).toBeDefined();
  });

  it("fires for streaming chunks", async () => {
    const agent = await freshAgent("hook-chunk-1");
    await agent.testChat("Hello");

    const count = await agent.getChunkCount();
    expect(count).toBeGreaterThan(0);
  });
});

// ── maxSteps property ───────────────────────────────────────────

describe("Think — maxSteps property", () => {
  it("respects maxSteps override on class", async () => {
    const agent = await freshToolAgent("hook-maxsteps");
    const result = await agent.testChat("Test");
    expect(result.done).toBe(true);
  });

  it("checks stopWhen after the step's tools returned", async () => {
    const agent = await freshToolAgent(
      `hook-stop-result-${crypto.randomUUID()}`
    );
    await agent.stopOnEchoResultForTest();
    const result = await agent.testChat("Call echo");
    expect(result.done).toBe(true);
    // The echo step's result met it: no model call after the tool.
    expect(await agent.getBeforeStepLog()).toHaveLength(1);
    expect(await agent.getAfterToolCallLog()).toHaveLength(1);
  });

  it("gives stopWhen each step's token usage", async () => {
    const agent = await freshToolAgent(
      `hook-stop-usage-${crypto.randomUUID()}`
    );
    await agent.stopOnTokenBudgetForTest(1);
    const result = await agent.testChat("Call echo");
    expect(result.done).toBe(true);
    expect(result.error).toBeUndefined();
    expect(await agent.getBeforeStepLog()).toHaveLength(1);
  });

  it("checks stopWhen after a step whose only tool call doesn't parse", async () => {
    const agent = await freshToolAgent(
      `hook-stop-invalid-${crypto.randomUUID()}`
    );
    await agent.useInvalidToolInputForTest();
    await agent.stopOnTokenBudgetForTest(1);
    const result = await agent.testChat("Call echo");
    expect(result.done).toBe(true);
    // The first step met the budget: no model call after it, though no
    // server tool ran.
    expect(await agent.getBeforeStepLog()).toHaveLength(1);
    expect(await agent.getAfterToolCallLog()).toHaveLength(0);
  });

  it("composes TurnConfig stopWhen with the maxSteps bound", async () => {
    const agent = await freshToolAgent("hook-stop-when-tool-call");
    await agent.stopAfterEchoToolCall();
    const result = await agent.testChat("Call echo");

    expect(result.done).toBe(true);
    expect(await agent.getBeforeStepLog()).toHaveLength(1);
    expect(await agent.getAfterToolCallLog()).toHaveLength(1);
  });

  it("works with tool-calling loop agent", async () => {
    const agent = await freshLoopToolAgent("hook-loop-ms");
    const messages = agent.getMessages();
    expect(messages).toBeDefined();
  });
});

// ── Convergence: hooks fire from all entry paths ────────────────

describe("Think — hook convergence", () => {
  it("beforeTurn fires from chat() RPC path", async () => {
    const agent = await freshAgent("hook-conv-chat");
    await agent.testChat("From chat");

    const log = await agent.getBeforeTurnLog();
    expect(log).toHaveLength(1);
  });

  it("beforeTurn fires from saveMessages path", async () => {
    const agent = await freshProgrammaticAgent("hook-conv-save");
    await agent.testSaveMessages([
      {
        id: crypto.randomUUID(),
        role: "user",
        parts: [{ type: "text", text: "From saveMessages" }]
      }
    ]);

    const opts = await agent.getCapturedOptions();
    expect(opts).toHaveLength(1);
  });
});

// ── Dynamic context (Phase 2) ───────────────────────────────────

async function freshSessionAgent(name: string) {
  return getAgentByName(env.ThinkSessionTestAgent, name);
}

describe("Think — dynamic context", () => {
  it("addContext registers a new block", async () => {
    const agent = await freshSessionAgent("dctx-add");
    await agent.addDynamicContext("notes", "User notes");

    const labels = await agent.getContextLabels();
    expect(labels).toContain("memory");
    expect(labels).toContain("notes");
  });

  it("addContext block appears in system prompt after refresh", async () => {
    const agent = await freshSessionAgent("dctx-prompt");
    await agent.addDynamicContext("extra", "Extra context block");
    await agent.setContextBlock("extra", "Some important content");
    const prompt = await agent.refreshPrompt();

    expect(prompt).toContain("EXTRA");
    expect(prompt).toContain("Some important content");
  });

  it("removeContext removes the block", async () => {
    const agent = await freshSessionAgent("dctx-remove");
    await agent.addDynamicContext("temp", "Temporary block");

    let labels = await agent.getContextLabels();
    expect(labels).toContain("temp");

    const removed = await agent.removeDynamicContext("temp");
    expect(removed).toBe(true);

    labels = await agent.getContextLabels();
    expect(labels).not.toContain("temp");
  });

  it("removeContext returns false for non-existent block", async () => {
    const agent = await freshSessionAgent("dctx-remove-none");
    const removed = await agent.removeDynamicContext("nonexistent");
    expect(removed).toBe(false);
  });

  it("removed block disappears from system prompt after refresh", async () => {
    const agent = await freshSessionAgent("dctx-remove-prompt");
    await agent.addDynamicContext("ephemeral", "Gone soon");
    await agent.setContextBlock("ephemeral", "Temporary data");
    await agent.refreshPrompt();

    let prompt = await agent.getSystemPromptSnapshot();
    expect(prompt).toContain("EPHEMERAL");

    await agent.removeDynamicContext("ephemeral");
    prompt = await agent.refreshPrompt();
    expect(prompt).not.toContain("EPHEMERAL");
  });

  it("dynamic block is writable by default", async () => {
    const agent = await freshSessionAgent("dctx-writable");
    await agent.addDynamicContext("writable_block");

    const details = await agent.getContextBlockDetails("writable_block");
    expect(details).toBeDefined();
    expect(details!.writable).toBe(true);
  });

  it("dynamic block content can be written via setContextBlock", async () => {
    const agent = await freshSessionAgent("dctx-write");
    await agent.addDynamicContext("data", "Stored data");
    await agent.setContextBlock("data", "Hello world");

    const content = await agent.getContextBlockContent("data");
    expect(content).toBe("Hello world");
  });

  it("session tools include set_context after adding writable block", async () => {
    const agent = await freshSessionAgent("dctx-tools");
    await agent.addDynamicContext("notes", "Notes block");

    const toolNames = await agent.getSessionToolNames();
    expect(toolNames).toContain("set_context");
  });

  it("addContext coexists with configureSession blocks", async () => {
    const agent = await freshSessionAgent("dctx-coexist");
    await agent.addDynamicContext("extra", "Extra block");
    await agent.setContextBlock("extra", "Extra content");
    await agent.setContextBlock("memory", "Memory content");
    const prompt = await agent.refreshPrompt();

    expect(prompt).toContain("MEMORY");
    expect(prompt).toContain("EXTRA");
    expect(prompt).toContain("Extra content");
    expect(prompt).toContain("Memory content");
  });

  it("dynamic block visible in chat turn tools", async () => {
    const agent = await freshAgent("dctx-turn");
    await agent.testChat("First turn");

    const log = await agent.getBeforeTurnLog();
    const tools = log[0].toolNames;

    expect(tools).not.toContain("set_context");
  });
});

// ── Host bridge methods (Phase 3) ───────────────────────────────

describe("Think — host bridge methods", () => {
  it("_hostWriteFile and _hostReadFile delegate to workspace", async () => {
    const agent = await freshAgent("host-ws-rw");
    await agent.hostWriteFile("test.txt", "hello world");
    const content = await agent.hostReadFile("test.txt");
    expect(content).toBe("hello world");
  });

  it("_hostReadFile returns null for missing file", async () => {
    const agent = await freshAgent("host-ws-miss");
    const content = await agent.hostReadFile("nonexistent.txt");
    expect(content).toBeNull();
  });

  it("_hostGetMessages returns conversation history", async () => {
    const agent = await freshAgent("host-msgs");
    await agent.testChat("Hello");

    const messages = await agent.hostGetMessages();
    expect(messages.length).toBeGreaterThanOrEqual(2);
    expect(messages[0].role).toBe("user");
    expect(messages[0].content).toBe("Hello");
  });

  it("_hostGetMessages respects limit", async () => {
    const agent = await freshAgent("host-msgs-limit");
    await agent.testChat("First");
    await agent.testChat("Second");

    const all = await agent.hostGetMessages();
    const limited = await agent.hostGetMessages(2);
    expect(limited.length).toBe(2);
    expect(limited.length).toBeLessThanOrEqual(all.length);
  });

  it("_hostGetSessionInfo returns message count", async () => {
    const agent = await freshAgent("host-info");
    await agent.testChat("Hello");

    const info = await agent.hostGetSessionInfo();
    expect(info.messageCount).toBeGreaterThanOrEqual(2);
  });

  it("_insideInferenceLoop is false outside a turn", async () => {
    const agent = await freshAgent("host-loop-flag");
    const inside = await agent.isInsideInferenceLoop();
    expect(inside).toBe(false);
  });

  it("_insideInferenceLoop is false after a completed turn", async () => {
    const agent = await freshAgent("host-loop-after");
    await agent.testChat("Hello");
    const inside = await agent.isInsideInferenceLoop();
    expect(inside).toBe(false);
  });

  it("sends a client the transcript addMessages changes outside a turn, before and after one", async () => {
    // What the class's `_insideInferenceLoop` flag decides, through public
    // behaviour: outside a turn, `addMessages` broadcasts the transcript.
    const room = `host-loop-broadcast-${crypto.randomUUID()}`;
    const agent = await freshAgent(room);
    const ws = await connectWS("ThinkTestAgent", room);
    try {
      const transcript = (id: string) => {
        const seen = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`no transcript with ${id}`)),
            5000
          );
          const handler = (e: MessageEvent) => {
            const msg = JSON.parse(e.data as string) as {
              type?: string;
              messages?: Array<{ id: string }>;
            };
            if (
              msg.type === "cf_agent_chat_messages" &&
              msg.messages?.some((message) => message.id === id)
            ) {
              clearTimeout(timer);
              ws.removeEventListener("message", handler);
              resolve();
            }
          };
          ws.addEventListener("message", handler);
        });
        // Awaited below; a failed write before it must not leave the
        // timer's rejection unhandled.
        seen.catch(() => {});
        return seen;
      };
      const note = (id: string): UIMessage => ({
        id,
        role: "user",
        parts: [{ type: "text", text: id }]
      });
      const before = transcript("before-a-turn");
      expect(
        await agent.addMessagesExpectingError([note("before-a-turn")])
      ).toBeNull();
      await before;
      const turn = await agent.testChat("Hello");
      expect(turn.done).toBe(true);
      expect(turn.error).toBeUndefined();
      const after = transcript("after-a-turn");
      expect(
        await agent.addMessagesExpectingError([note("after-a-turn")])
      ).toBeNull();
      await after;
    } finally {
      await closeWS(ws);
    }
  });

  it("_hostSetContext writes to a context block", async () => {
    const agent = await freshSessionAgent("host-set-ctx");
    await agent.hostSetContext("memory", "Set via host bridge");
    const content = await agent.hostGetContext("memory");
    expect(content).toBe("Set via host bridge");
  });

  it("_hostGetContext returns null for non-existent block", async () => {
    const agent = await freshSessionAgent("host-get-ctx-miss");
    const content = await agent.hostGetContext("nonexistent");
    expect(content).toBeNull();
  });

  it("_hostDeleteFile removes a file", async () => {
    const agent = await freshAgent("host-del");
    await agent.hostWriteFile("temp.txt", "delete me");
    const deleted = await agent.hostDeleteFile("temp.txt");
    expect(deleted).toBe(true);
    const content = await agent.hostReadFile("temp.txt");
    expect(content).toBeNull();
  });

  it("_hostDeleteFile returns false for missing file", async () => {
    const agent = await freshAgent("host-del-miss");
    const deleted = await agent.hostDeleteFile("nope.txt");
    expect(deleted).toBe(false);
  });

  it("_hostListFiles lists directory contents", async () => {
    const agent = await freshAgent("host-list");
    await agent.hostWriteFile("dir/a.txt", "aaa");
    await agent.hostWriteFile("dir/b.txt", "bbb");
    const entries = await agent.hostListFiles("dir");
    const names = entries.map((e: { name: string }) => e.name);
    expect(names).toContain("a.txt");
    expect(names).toContain("b.txt");
  });

  it("_hostGetMessages with limit=0 returns empty array", async () => {
    const agent = await freshAgent("host-limit0");
    await agent.testChat("Hello");
    const messages = await agent.hostGetMessages(0);
    expect(messages).toEqual([]);
  });

  it("_hostSendMessage injects a user message", async () => {
    const agent = await freshAgent("host-send");
    await agent.testChat("First");
    await agent.hostSendMessage("Injected message");

    const messages = await agent.hostGetMessages();
    const texts = messages.map((m: { content: string }) => m.content);
    expect(texts).toContain("Injected message");

    const cached = (await agent.getCachedMessagesForTest()) as UIMessage[];
    const lastCached = cached[cached.length - 1];
    expect(lastCached.role).toBe("user");
    expect(lastCached.parts).toEqual([
      { type: "text", text: "Injected message" }
    ]);

    const publicMessages = (await agent.getMessages()) as UIMessage[];
    expect(publicMessages[publicMessages.length - 1]).toEqual(lastCached);
  });
});

// ── beforeTurn TurnConfig overrides ─────────────────────────────

describe("Think — beforeTurn config overrides", () => {
  it("maxSteps override is applied per-turn", async () => {
    const agent = await freshAgent("bt-maxsteps");
    await agent.setTurnConfigOverride({ maxSteps: 1 });
    const result = await agent.testChat("Hello");
    expect(result.done).toBe(true);
  });

  it("beforeTurn still sees original system prompt when override is set", async () => {
    const agent = await freshAgent("bt-system");
    await agent.setTurnConfigOverride({ system: "You are a pirate." });
    await agent.testChat("With override");

    const log = await agent.getBeforeTurnLog();
    expect(log[0].system).toContain("You are a careful, capable assistant");
    expect(log[0].system).toContain("You are running inside a Think agent.");
  });

  it("accepts instructions as the preferred TurnConfig system prompt name", async () => {
    const agent = await freshAgent("bt-instructions");
    await agent.setTurnConfigOverride({ instructions: "You are a pirate." });
    const result = await agent.testChat("With instructions override");

    expect(result.done).toBe(true);
  });

  it("activeTools override limits tool availability", async () => {
    const agent = await freshAgent("bt-active");
    await agent.setTurnConfigOverride({ activeTools: ["read"] });
    const result = await agent.testChat("Restricted tools");
    expect(result.done).toBe(true);
  });

  it("ends a turn at its timeout when the model never answers", async () => {
    const agent = await freshAgent("bt-timeout");
    // The model's call ends only when its signal aborts.
    await agent.hangModelWithTurnTimeoutForTest({ totalMs: 200 });

    const result = await agent.testChat("Too slow");

    // The turn is over, and no reply is stored for it.
    expect(result.done).toBe(true);
    expect(
      ((await agent.getStoredMessages()) as UIMessage[]).map(
        (message) => message.role
      )
    ).toEqual(["user"]);
  }, 12_000);

  it("merges a step's provider options onto the turn's for that model call", async () => {
    const agent = await freshAgent("bs-provider-options");
    await agent.setTurnConfigOverride({
      providerOptions: { test: { mode: "turn", keep: 1 } }
    });
    await agent.setStepProviderOptionsForTest({ test: { mode: "step" } });

    await agent.testChat("Step options");

    expect(await agent.getLastModelCallSettings()).toMatchObject({
      providerOptions: { test: { mode: "step", keep: 1 } }
    });
  });

  it("accepts stable AI SDK call settings from TurnConfig", async () => {
    const agent = await freshAgent("bt-call-settings");
    await agent.setTurnConfigOverride({
      maxOutputTokens: 123,
      temperature: 0.2,
      topP: 0.8,
      topK: 40,
      presencePenalty: 0.1,
      frequencyPenalty: 0.3,
      stopSequences: ["STOP"],
      seed: 1234,
      maxRetries: 0,
      timeout: { totalMs: 10_000, chunkMs: 5_000 },
      headers: { "x-test-turn": "enabled" },
      providerOptions: { test: { mode: "turn" } }
    });

    const result = await agent.testChat("Use call settings");
    const settings = await agent.getLastModelCallSettings();

    expect(result.done).toBe(true);
    expect(settings).toMatchObject({
      maxOutputTokens: 123,
      temperature: 0.2,
      topP: 0.8,
      topK: 40,
      presencePenalty: 0.1,
      frequencyPenalty: 0.3,
      stopSequences: ["STOP"],
      seed: 1234,
      headers: { "x-test-turn": "enabled" },
      providerOptions: { test: { mode: "turn" } }
    });
  });

  it("output override is accepted on TurnConfig and forwarded to streamText", async () => {
    // Regression for #1383 — TurnConfig.output should be a structurally
    // valid field that the AI SDK accepts. We construct the Output spec
    // inside the DO (it contains Promises that can't cross the RPC
    // boundary) and verify the turn completes; the AI SDK will throw at
    // the streamText boundary if the field isn't honored.
    const agent = await freshAgent("bt-output");
    await agent.setTurnConfigOutputText();
    const result = await agent.testChat("Structured-output turn");
    expect(result.done).toBe(true);
  });

  it("returns the parsed structured output on a wait-mode TurnResult (#2263)", async () => {
    const agent = await freshAgent(`bt-output-wait-${crypto.randomUUID()}`);
    await agent.setResponse(JSON.stringify({ answer: "42" }));
    await agent.setTurnConfigOutputObject();

    const result = await agent.runTurnWaitForTest("What is the answer?");

    expect(result.status).toBe("completed");
    expect(JSON.parse(result.outputJson ?? "null")).toEqual({ answer: "42" });
  });

  it("returns structured output a schema transform made a bigint", async () => {
    const agent = await freshAgent(`bt-output-bigint-${crypto.randomUUID()}`);
    await agent.setResponse(JSON.stringify({ answer: "42" }));
    await agent.setTurnConfigOutputBigInt();
    expect(await agent.runTurnOutputAnswerForTest("What is the answer?")).toBe(
      "bigint 42"
    );
  });

  it("errors a structured turn whose step limit ends it after a tool call", async () => {
    const agent = await freshToolAgent(
      `bt-output-steps-${crypto.randomUUID()}`
    );
    await agent.setOneStepOutputForTest();
    // The one model call calls a tool: no answer, so no output, and an error.
    const result = await agent.runTurnStatusForTest("use the echo tool");
    expect(result).toMatchObject({ status: "error", hasOutput: false });
  });

  it("errors a wait-mode turn whose structured output does not parse (#2263)", async () => {
    const agent = await freshAgent(`bt-output-bad-${crypto.randomUUID()}`);
    await agent.setResponse("not json");
    await agent.setTurnConfigOutputObject();

    const result = await agent.runTurnWaitForTest("What is the answer?");

    expect(result.status).toBe("error");
    expect(result.outputJson).toBeUndefined();
  });

  it("returns structured output from a wait-mode continuation", async () => {
    const agent = await freshAgent(`bt-output-cont-${crypto.randomUUID()}`);
    await agent.setResponse(JSON.stringify({ answer: "41" }));
    await agent.setTurnConfigOutputObject();
    await agent.runTurnWaitForTest("What is the answer?");

    await agent.setResponse(JSON.stringify({ answer: "42" }));
    const result = await agent.runTurnWaitForTest("", { continuation: true });

    expect(result.status).toBe("completed");
    expect(JSON.parse(result.outputJson ?? "null")).toEqual({ answer: "42" });
  });

  it("errors a wait-mode continuation whose structured output does not parse", async () => {
    const agent = await freshAgent(`bt-output-cont-bad-${crypto.randomUUID()}`);
    await agent.setResponse(JSON.stringify({ answer: "41" }));
    await agent.setTurnConfigOutputObject();
    await agent.runTurnWaitForTest("What is the answer?");

    await agent.setResponse("not json");
    const result = await agent.runTurnWaitForTest("", { continuation: true });

    expect(result.status).toBe("error");
    expect(result.outputJson).toBeUndefined();
  });

  it("keeps structured output when an overridden continueLastTurn delegates to super", async () => {
    const agent = await getAgentByName(
      env.ThinkContinueOverrideTestAgent,
      `bt-output-override-${crypto.randomUUID()}`
    );
    await agent.setResponse(JSON.stringify({ answer: "41" }));
    await agent.setTurnConfigOutputObject();
    await agent.runTurnWaitForTest("What is the answer?");

    await agent.setResponse(JSON.stringify({ answer: "42" }));
    const valid = await agent.runTurnWaitForTest("", { continuation: true });
    expect(valid.status).toBe("completed");
    expect(JSON.parse(valid.outputJson ?? "null")).toEqual({ answer: "42" });

    await agent.setResponse("not json");
    const invalid = await agent.runTurnWaitForTest("", { continuation: true });
    expect(invalid.status).toBe("error");
    expect(invalid.outputJson).toBeUndefined();
  });

  it("gives an overridden continueLastTurn the channel runTurn's continuation names", async () => {
    const agent = await getAgentByName(
      env.ThinkContinueOverrideTestAgent,
      `bt-override-channel-${crypto.randomUUID()}`
    );
    await agent.runTurnWaitForTest("What is the answer?");
    await agent.runTurnContinuationOnChannelForTest("voice");
    expect(await agent.continueChannelsForTest()).toEqual(["voice"]);
  });

  it("keeps the status an overridden continueLastTurn returns", async () => {
    const agent = await getAgentByName(
      env.ThinkContinueOverrideTestAgent,
      `bt-output-override-status-${crypto.randomUUID()}`
    );
    await agent.setResponse(JSON.stringify({ answer: "41" }));
    await agent.setTurnConfigOutputObject();
    await agent.runTurnWaitForTest("What is the answer?");
    await agent.configureContinueOverrideForTest({ forcedStatus: "error" });

    await agent.setResponse(JSON.stringify({ answer: "42" }));
    const result = await agent.runTurnWaitForTest("", { continuation: true });

    expect(result.status).toBe("error");
    expect(JSON.parse(result.outputJson ?? "null")).toEqual({ answer: "42" });
    // A turn the override reports failed carries no reply, as on Think.
    expect(result.messageText).toBeUndefined();
  });

  it("keeps structured output for overlapping overridden continuations", async () => {
    const agent = await getAgentByName(
      env.ThinkContinueOverrideTestAgent,
      `bt-output-override-overlap-${crypto.randomUUID()}`
    );
    await agent.setResponse(JSON.stringify({ answer: "41" }));
    await agent.setTurnConfigOutputObject();
    await agent.runTurnWaitForTest("What is the answer?");
    await agent.configureContinueOverrideForTest({ delayBeforeSuperMs: 50 });

    await agent.setResponse(JSON.stringify({ answer: "42" }));
    const results = await Promise.all([
      agent.runTurnWaitForTest("", { continuation: true }),
      agent.runTurnWaitForTest("", { continuation: true })
    ]);

    for (const result of results) {
      expect(result.status).toBe("completed");
      expect(JSON.parse(result.outputJson ?? "null")).toEqual({ answer: "42" });
    }
  });

  it("omits output from a wait-mode turn without a structured output spec", async () => {
    const agent = await freshAgent(`bt-output-none-${crypto.randomUUID()}`);
    await agent.setResponse("plain answer");

    const result = await agent.runTurnWaitForTest("hello");

    expect(result.status).toBe("completed");
    expect(result.outputJson).toBeUndefined();
    expect(result.messageText).toBe("plain answer");
  });

  it("experimental_transform override is forwarded to streamText and applied", async () => {
    // #1714 — TurnConfig.experimental_transform should reach streamText so
    // callers can inspect/rewrite the stream. The transform here upper-cases
    // every text-delta; we assert the persisted assistant text is upper-cased.
    const agent = await freshAgent("bt-transform");
    await agent.setResponse("hello from the assistant");
    await agent.setTurnConfigTransform();

    const result = await agent.testChat("Transform turn");
    expect(result.done).toBe(true);

    const messages = (await agent.getMessages()) as UIMessage[];
    const assistant = messages.filter((m) => m.role === "assistant");
    const last = assistant[assistant.length - 1];
    const text = last.parts
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("");
    expect(text).toBe("HELLO FROM THE ASSISTANT");
  });

  it("repairToolCall repairs invalid tool input before execution", async () => {
    const agent = await freshToolAgent("bt-tool-call-repair");
    await agent.enableToolCallRepairForTest();

    const result = await agent.testChat("Repair the tool call");

    expect(result).toMatchObject({ done: true, error: undefined });
    expect(await agent.getEchoExecuteCount()).toBe(1);
    expect(await agent.getBeforeToolCallLog()).toEqual([
      { toolName: "echo", inputJson: '{"message":"repaired"}' }
    ]);
    expect(await agent.getAfterToolCallLog()).toEqual([
      {
        toolName: "echo",
        inputJson: '{"message":"repaired"}',
        outputJson: '"echo: repaired"'
      }
    ]);
  });

  it("sends reasoning chunks by default on the chat() path", async () => {
    const agent = await freshAgent("bt-reasoning-default");
    await agent.setReasoningResponse("Final answer", "Visible thinking");

    const result = await agent.testChat("Show reasoning");
    const types = eventTypes(result.events);

    expect(types).toContain("reasoning-start");
    expect(types).toContain("reasoning-delta");
    expect(types).toContain("reasoning-end");
  });

  it("uses the instance-level sendReasoning default", async () => {
    const agent = await freshAgent("bt-reasoning-instance");
    await agent.setSendReasoningDefault(false);
    await agent.setReasoningResponse("Final answer", "Hidden thinking");

    const result = await agent.testChat("Hide reasoning");
    const types = eventTypes(result.events);

    expect(types).not.toContain("reasoning-start");
    expect(types).not.toContain("reasoning-delta");
    expect(types).not.toContain("reasoning-end");
    expect(types).toContain("text-delta");
  });

  it("allows TurnConfig to suppress reasoning for one turn", async () => {
    const agent = await freshAgent("bt-reasoning-turn-false");
    await agent.setReasoningResponse("Final answer", "Hidden thinking");
    await agent.setTurnConfigOverride({ sendReasoning: false });

    const result = await agent.testChat("Hide reasoning this turn");
    const types = eventTypes(result.events);

    expect(types).not.toContain("reasoning-delta");
    expect(types).toContain("text-delta");
  });

  it("allows TurnConfig to send reasoning when the instance default is false", async () => {
    const agent = await freshAgent("bt-reasoning-turn-true");
    await agent.setSendReasoningDefault(false);
    await agent.setReasoningResponse("Final answer", "Visible thinking");
    await agent.setTurnConfigOverride({ sendReasoning: true });

    const result = await agent.testChat("Show reasoning this turn");
    const types = eventTypes(result.events);

    expect(types).toContain("reasoning-delta");
    expect(types).toContain("text-delta");
  });

  it("applies sendReasoning on the WebSocket stream path", async () => {
    const room = "bt-reasoning-ws";
    const agent = await freshAgent(room);
    await agent.setTurnConfigOverride({ sendReasoning: false });
    await agent.setReasoningResponse("Final answer", "Hidden thinking");

    const ws = await connectWS("ThinkTestAgent", room);
    const done = waitForDone(ws);
    sendChatRequest(ws, "Hide reasoning over WebSocket");
    const messages = await done;
    await closeWS(ws);

    const types = websocketChunkTypes(messages);
    expect(types).not.toContain("reasoning-delta");
    expect(types).toContain("text-delta");
  });
});

describe("a tool-call id reused across replies", () => {
  // Two replies that both ask to approve `call_1`; a tab answers over its
  // WebSocket, by the approval's id or with none.
  async function reusedRequests(room: string) {
    const agent = await freshAgent(room);
    const request = (approvalId: string) =>
      ({
        type: "tool-calculate",
        toolCallId: "call_1",
        state: "approval-requested",
        input: {},
        approval: { id: approvalId }
      }) as unknown as UIMessage["parts"][number];
    const text = (t: string) =>
      [{ type: "text", text: t }] as UIMessage["parts"];
    await agent.persistTestMessage({
      id: "u1",
      role: "user",
      parts: text("one")
    });
    await agent.persistTestMessage({
      id: "a1",
      role: "assistant",
      parts: [request("approval_a")]
    });
    await agent.persistTestMessage({
      id: "u2",
      role: "user",
      parts: text("two")
    });
    await agent.persistTestMessage({
      id: "a2",
      role: "assistant",
      parts: [request("approval_b")]
    });
    const state = async (id: string) =>
      (
        ((await agent.getStoredMessages()) as UIMessage[]).find(
          (m) => m.id === id
        )?.parts[0] as { state?: string } | undefined
      )?.state;
    return { state };
  }

  it("answers the latest request a tab's decision names, by id or with none, and leaves the older one", async () => {
    for (const approvalId of ["approval_b", undefined]) {
      const room = `reused-ws-${crypto.randomUUID()}`;
      const { state } = await reusedRequests(room);
      const ws = await connectWS("ThinkTestAgent", room);
      const decide = () =>
        ws.send(
          JSON.stringify({
            type: MSG_TOOL_APPROVAL,
            toolCallId: "call_1",
            approved: false,
            ...(approvalId !== undefined && { approvalId })
          })
        );
      decide();
      // An id-less decision sent again finds no request left on the latest
      // reply and doesn't fall back onto the older one. Both arrive before
      // the reads below, which the object runs after them.
      if (approvalId === undefined) decide();
      await vi.waitFor(async () =>
        expect(await state("a2")).toBe("output-denied")
      );
      expect(await state("a1")).toBe("approval-requested");
      ws.close();
    }
  });

  it("applies an approval to the request its approval id names", async () => {
    const agent = await freshAgent(`reused-approval-${crypto.randomUUID()}`);
    const request = (approvalId: string, a: number) =>
      ({
        type: "tool-calculate",
        toolCallId: "call_1",
        state: "approval-requested",
        input: { a },
        approval: { id: approvalId }
      }) as unknown as UIMessage["parts"][number];
    const text = (t: string) =>
      [{ type: "text", text: t }] as UIMessage["parts"];
    await agent.persistTestMessage({
      id: "u1",
      role: "user",
      parts: text("one")
    });
    await agent.persistTestMessage({
      id: "a1",
      role: "assistant",
      parts: [request("approval_a", 1)]
    });
    await agent.persistTestMessage({
      id: "u2",
      role: "user",
      parts: text("two")
    });
    await agent.persistTestMessage({
      id: "a2",
      role: "assistant",
      parts: [request("approval_b", 2)]
    });

    await agent.applyToolApprovalForTest("call_1", false, "approval_a");

    const stored = (await agent.getStoredMessages()) as UIMessage[];
    const state = (id: string) =>
      (
        stored.find((m) => m.id === id)?.parts[0] as
          | { state?: string }
          | undefined
      )?.state;
    expect(state("a1")).toBe("output-denied");
    expect(state("a2")).toBe("approval-requested");
  });

  it("does not move a repeated id-less decision onto an older request", async () => {
    const agent = await freshAgent(`reused-idless-${crypto.randomUUID()}`);
    const request = (approvalId: string) =>
      ({
        type: "tool-calculate",
        toolCallId: "call_1",
        state: "approval-requested",
        input: {},
        approval: { id: approvalId }
      }) as unknown as UIMessage["parts"][number];
    const text = (t: string) =>
      [{ type: "text", text: t }] as UIMessage["parts"];
    await agent.persistTestMessage({
      id: "u1",
      role: "user",
      parts: text("one")
    });
    await agent.persistTestMessage({
      id: "a1",
      role: "assistant",
      parts: [request("approval_a")]
    });
    await agent.persistTestMessage({
      id: "u2",
      role: "user",
      parts: text("two")
    });
    await agent.persistTestMessage({
      id: "a2",
      role: "assistant",
      parts: [request("approval_b")]
    });

    await agent.applyToolApprovalForTest("call_1", false);
    await agent.applyToolApprovalForTest("call_1", false);

    const stored = (await agent.getStoredMessages()) as UIMessage[];
    const state = (id: string) =>
      (
        stored.find((m) => m.id === id)?.parts[0] as
          | { state?: string }
          | undefined
      )?.state;
    expect(state("a2")).toBe("output-denied");
    expect(state("a1")).toBe("approval-requested");
  });
});
