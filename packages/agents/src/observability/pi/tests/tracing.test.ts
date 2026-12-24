import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall
} from "@earendil-works/pi-ai";
import {
  GenerationTask,
  hook,
  ProviderDoc,
  type Conversation,
  type Extension,
  type ToolRegistration
} from "@earendil-works/pi-durable";
import { MAX_QUEUED_RUNS } from "../tracer";
import type { Models } from "@earendil-works/pi-ai/models";
import { obj, str } from "@earendil-works/pi-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExportedSpan, PiTracingContent, TracingWarning } from "../index";
import {
  BACKEND_MAX_SPAN_BYTES,
  backendSpanBytes,
  context,
  DELEGATION,
  LastingStorage,
  openRuns,
  openTestAgent,
  SPAWN,
  TOOLS
} from "./harness";

/** pi's session ID for the conversation (`pi.provider`), as a host reads it. */
async function sessionIdOf(conversation: Conversation): Promise<string> {
  return conversation.commit(
    async (tx) => (await tx.doc(ProviderDoc, conversation.id)).sessionId,
    context
  );
}

type Agent = Awaited<ReturnType<typeof openTestAgent>>;
const open: Agent[] = [];
async function agent(options: Parameters<typeof openTestAgent>[0]) {
  const a = await openTestAgent(options);
  open.push(a);
  return a;
}
afterEach(async () => {
  await Promise.all(open.splice(0).map((a) => a.close()));
  vi.restoreAllMocks();
});

const byName = (spans: ExportedSpan[], name: string) =>
  spans.filter((s) => s.name === name);
const one = (spans: ExportedSpan[], name: string) => {
  const found = byName(spans, name);
  const [span] = found;
  expect(found, name).toHaveLength(1);
  if (span === undefined) throw new Error(`no ${name} span`);
  return span;
};
const tokens = (s: ExportedSpan) =>
  Number(s.attributes["gen_ai.usage.input_tokens"]);

/** Collects tracing's warnings, instead of `console.warn`. */
function warnings() {
  const seen: TracingWarning[] = [];
  return {
    seen,
    onError: (warning: TracingWarning) => void seen.push(warning)
  };
}

const Query = obj({ query: str() });

/** A tool that waits for `release()` or its call's abort before it answers, saying when it started. */
function gatedTool() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  const wait: ToolRegistration<typeof Query> = {
    name: "wait",
    description: "Waits.",
    parameters: Query,
    replay: "safe",
    async execute(_args, _api, ctx) {
      started();
      await Promise.race([
        gate,
        new Promise((resolve) =>
          ctx.abortSignal?.addEventListener("abort", resolve, { once: true })
        )
      ]);
      return { output: [{ type: "text", text: "ok" }] };
    }
  };
  // SAFETY: pi's registration type is invariant in its parameters; erasing
  // them is how a host lists tools.
  const extension: Extension = {
    name: "wait",
    tools: [wait as ToolRegistration]
  };
  return { extension, release, running };
}

describe("GenAI spans from a pi harness", () => {
  it("traces a run as invoke_agent with its chats and tool calls, in one trace", async () => {
    const a = await agent({
      responses: [
        fauxAssistantMessage(fauxToolCall("lookup", { query: "meaning" }), {
          stopReason: "toolUse"
        }),
        fauxAssistantMessage(fauxText("It is 42."))
      ]
    });
    const settled = await a.ask("What is the meaning?");
    expect(settled.status).toBe("done");
    const spans = await a.spans();

    const invoke = one(spans, "invoke_agent test-agent");
    const chats = byName(spans, "chat faux-1");
    const tool = one(spans, "execute_tool lookup");
    expect(chats).toHaveLength(2);
    expect(new Set(spans.map((s) => s.traceId)).size).toBe(1);
    expect(openRuns(a.tracing)).toBe(0);
    for (const child of [...chats, tool])
      expect(child.parentSpanId).toBe(invoke.spanId);
    expect(invoke.parentSpanId).toBeUndefined();
    expect(invoke.kind).toBe(1);
    expect(chats[0]?.kind).toBe(3);

    expect(invoke.attributes).toMatchObject({
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.name": "test-agent",
      "gen_ai.agent.id": "agent-1",
      "gen_ai.conversation.id": "chat-1",
      "gen_ai.request.model": "faux-1",
      "gen_ai.response.finish_reasons": ["stop"]
    });
    expect(invoke.attributes).not.toHaveProperty(
      "cloudflare.agents.integration.name"
    );
    expect(
      JSON.parse(String(invoke.attributes["gen_ai.input.messages"]))
    ).toEqual([
      {
        role: "user",
        parts: [{ type: "text", content: "What is the meaning?" }]
      }
    ]);
    expect(invoke.attributes["gen_ai.output.messages"]).toContain("It is 42.");
    // Usage is on each model request, not summed on the run.
    expect(invoke.attributes["gen_ai.usage.input_tokens"]).toBeUndefined();
    for (const chat of chats) expect(tokens(chat)).toBeGreaterThan(0);

    expect(chats[0]?.attributes["gen_ai.response.finish_reasons"]).toEqual([
      "tool_call"
    ]);
    expect(chats[0]?.attributes["gen_ai.tool.definitions"]).toContain(
      '"name":"lookup"'
    );
    expect(tool.attributes).toMatchObject({
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "lookup",
      "gen_ai.tool.call.arguments": '{"query":"meaning"}',
      "gen_ai.tool.call.result": '{"query":"meaning","answer":42}'
    });
    expect(invoke.resource["service.name"]).toBe("pi");
    expect(invoke.scope).toBe("agents/observability/pi");
  });

  it("nests a subagent's run under the tool call that started it, named after the tool by default", async () => {
    const a = await agent({
      responses: [
        fauxAssistantMessage(
          fauxToolCall("delegate", { agent: "researcher", task: "Find it." }),
          { stopReason: "toolUse" }
        ),
        fauxAssistantMessage(fauxText("Found.")), // the subagent
        fauxAssistantMessage(fauxText("The researcher found it."))
      ]
    });
    await a.ask("Delegate this.");
    const spans = await a.spans();

    const root = one(spans, "invoke_agent test-agent");
    const tool = one(spans, "execute_tool delegate");
    const child = one(spans, "invoke_agent delegate");
    expect(tool.parentSpanId).toBe(root.spanId);
    expect(child.parentSpanId).toBe(tool.spanId);
    expect(child.traceId).toBe(root.traceId);
    const childChats = spans.filter((s) => s.parentSpanId === child.spanId);
    expect(childChats.map((s) => s.name)).toEqual(["chat faux-1"]);
    expect(childChats[0]?.attributes["gen_ai.agent.name"]).toBe("delegate");
    expect(child.attributes["gen_ai.input.messages"]).toContain("Find it.");
    // A subagent takes its root run's conversation.
    expect(child.attributes["gen_ai.conversation.id"]).toBe(
      root.attributes["gen_ai.conversation.id"]
    );
    // The subagent's usage is on its own request.
    expect(tokens(childChats[0] ?? child)).toBeGreaterThan(0);
  });

  it("names agents as the host chooses, once per run", async () => {
    const asked: { conversationId: number; parent?: string }[] = [];
    const a = await agent({
      agentName: (run) => {
        asked.push({
          conversationId: run.conversationId,
          ...(run.parent ? { parent: run.parent.name } : {})
        });
        const name = run.parent?.arguments.agent;
        return typeof name === "string" ? name : "concierge";
      },
      responses: [
        fauxAssistantMessage(
          fauxToolCall("delegate", { agent: "researcher", task: "Find it." }),
          { stopReason: "toolUse" }
        ),
        fauxAssistantMessage(fauxText("Found.")),
        fauxAssistantMessage(fauxText("Done."))
      ]
    });
    await a.ask("Delegate this.");
    const names = (await a.spans())
      .filter((s) => s.name.startsWith("invoke_agent"))
      .map((s) => s.name);
    expect(names.sort()).toEqual([
      "invoke_agent concierge",
      "invoke_agent researcher"
    ]);
    // Once for each run; the subagent with its own conversation and its call.
    expect(asked).toHaveLength(2);
    expect(asked[1]?.parent).toBe("delegate");
    expect(asked[1]?.conversationId).not.toBe(asked[0]?.conversationId);
  });

  it("names the runs that aren't subagents with a string, and subagents after their tool", async () => {
    const a = await agent({
      agentName: "concierge",
      responses: [
        fauxAssistantMessage(
          fauxToolCall("delegate", { agent: "researcher", task: "Find it." }),
          { stopReason: "toolUse" }
        ),
        fauxAssistantMessage(fauxText("Found.")),
        fauxAssistantMessage(fauxText("Done."))
      ]
    });
    await a.ask("Delegate this.");
    const names = (await a.spans())
      .filter((s) => s.name.startsWith("invoke_agent"))
      .map((s) => s.name);
    expect(names.sort()).toEqual([
      "invoke_agent concierge",
      "invoke_agent delegate"
    ]);
  });

  it("nests a subagent's later run under the call that created it, when a task that call created submits it", async () => {
    const a = await agent({
      conversationId: undefined,
      extensions: [SPAWN],
      responses: [
        fauxAssistantMessage(fauxToolCall("spawn", { task: "Watch it." }), {
          stopReason: "toolUse"
        }),
        fauxAssistantMessage(fauxText("Spawned it.")),
        fauxAssistantMessage(fauxText("Watched.")),
        fauxAssistantMessage(fauxText("Noted."))
      ]
    });
    await a.ask("Spawn a helper.");
    let spans = await a.spans();
    for (let i = 0; i < 50; i++) {
      if (byName(spans, "invoke_agent test-agent").length >= 2) break;
      await a.harness.waitForIdle(context);
      spans = await a.spans();
    }

    const tool = one(spans, "execute_tool spawn");
    const root = spans.find((s) => s.spanId === tool.parentSpanId);
    // The reporter messaged the child: a subagent of the call that created
    // both, though the call had returned. Named after the tool, in the
    // root's conversation and trace.
    const child = one(spans, "invoke_agent spawn");
    expect(child.parentSpanId).toBe(tool.spanId);
    expect(child.traceId).toBe(tool.traceId);
    // The root's: pi's session ID for the root conversation, not the child's.
    expect(child.attributes["gen_ai.conversation.id"]).toBe(
      await sessionIdOf(a.root)
    );
    expect(child.attributes["gen_ai.conversation.id"]).toBe(
      root?.attributes["gen_ai.conversation.id"]
    );
    expect(child.attributes["pi.conversation.id"]).not.toBe(a.root.id);
    const childChat = spans.find((s) => s.parentSpanId === child.spanId);
    expect(childChat?.attributes["gen_ai.agent.name"]).toBe("spawn");
    // The report went to the reporter's own conversation: the parent's own
    // run, in a trace of its own, not a subagent.
    const runs = byName(spans, "invoke_agent test-agent");
    expect(runs).toHaveLength(2);
    const report = runs.find((s) => s.spanId !== root?.spanId);
    expect(report?.traceId).not.toBe(tool.traceId);
    expect(report?.parentSpanId).toBeUndefined();
    expect(report?.attributes["pi.conversation.id"]).toBe(a.root.id);
  });

  it("defaults gen_ai.conversation.id to pi's session ID for the conversation, on every span from its first run", async () => {
    const a = await agent({
      conversationId: undefined,
      responses: [
        fauxAssistantMessage(fauxToolCall("lookup", { query: "x" }), {
          stopReason: "toolUse"
        }),
        fauxAssistantMessage(fauxText("Found.")),
        fauxAssistantMessage(fauxText("Again."))
      ]
    });
    // The first run of a new conversation: pi makes the ID during it.
    await a.ask("Look it up.");
    await a.ask("And again.");
    const spans = await a.spans();
    expect(byName(spans, "invoke_agent test-agent")).toHaveLength(2);
    expect(byName(spans, "execute_tool lookup")).toHaveLength(1);
    const session = await sessionIdOf(a.root);
    expect(session).toMatch(/^[0-9a-f-]{36}$/);
    for (const span of spans)
      expect([span.name, span.attributes["gen_ai.conversation.id"]]).toEqual([
        span.name,
        session
      ]);
    const run = byName(spans, "invoke_agent test-agent")[0];
    expect(run?.attributes["pi.conversation.id"]).toBe(a.root.id);
  });

  it("keeps the host's conversationId over pi's session ID, on every span", async () => {
    const a = await agent({
      responses: [
        fauxAssistantMessage(fauxToolCall("lookup", { query: "x" }), {
          stopReason: "toolUse"
        }),
        fauxAssistantMessage(fauxText("Found."))
      ]
    });
    await a.ask("Look it up.");
    const spans = await a.spans();
    expect(spans.length).toBeGreaterThan(2);
    for (const span of spans)
      expect(span.attributes["gen_ai.conversation.id"]).toBe("chat-1");
  });

  it("adds the host's attributes to the run, less tracing's own keys", async () => {
    const asked: (number | undefined)[] = [];
    const a = await agent({
      attributes: (run) => {
        asked.push(run.submissionId);
        return {
          "app.user.id": "u1",
          "gen_ai.agent.name": "forged",
          "pi.task.id": 0
        };
      },
      responses: [
        fauxAssistantMessage(fauxToolCall("lookup", { query: "q" }), {
          stopReason: "toolUse"
        }),
        fauxAssistantMessage(fauxText("Done."))
      ]
    });
    await a.ask("Look it up.");
    const spans = await a.spans();
    // On every span of the run, asked once, tracing's own keys kept.
    expect(spans.map((s) => s.name).sort()).toEqual([
      "chat faux-1",
      "chat faux-1",
      "execute_tool lookup",
      "invoke_agent test-agent"
    ]);
    for (const span of spans) {
      expect(span.attributes["app.user.id"], span.name).toBe("u1");
      expect(span.attributes["pi.task.id"], span.name).not.toBe(0);
    }
    const run = one(spans, "invoke_agent test-agent");
    expect(run.attributes["gen_ai.agent.name"]).toBe("test-agent");
    expect(asked).toEqual([expect.any(Number)]);
  });

  it("asks a subagent's run for its own attributes, for its own spans", async () => {
    const asked: (string | undefined)[] = [];
    const a = await agent({
      attributes: (run) => {
        asked.push(run.parent?.name);
        return { "app.run": run.parent ? "subagent" : "root" };
      },
      responses: [
        fauxAssistantMessage(
          fauxToolCall("delegate", { agent: "researcher", task: "Find it." }),
          { stopReason: "toolUse" }
        ),
        fauxAssistantMessage(fauxText("Found.")), // the subagent
        fauxAssistantMessage(fauxText("The researcher found it."))
      ]
    });
    await a.ask("Delegate this.");
    const spans = await a.spans();
    const child = one(spans, "invoke_agent delegate");
    for (const span of spans) {
      const inChild = span === child || span.parentSpanId === child.spanId;
      expect(span.attributes["app.run"], span.name).toBe(
        inChild ? "subagent" : "root"
      );
    }
    expect([...asked].sort()).toEqual(["delegate", undefined]);
  });

  it("records no content when every rung of the ladder is off", async () => {
    const a = await agent({
      content: false,
      responses: [
        fauxAssistantMessage(fauxToolCall("lookup", { query: "secret" }), {
          stopReason: "toolUse"
        }),
        fauxAssistantMessage(fauxToolCall("broken", { query: "secret" }), {
          stopReason: "toolUse"
        }),
        fauxAssistantMessage(fauxText("The secret."))
      ]
    });
    await a.ask("Tell me the secret.");
    const spans = await a.spans();
    for (const span of spans) {
      for (const key of [
        "gen_ai.input.messages",
        "gen_ai.output.messages",
        "gen_ai.system_instructions",
        "gen_ai.tool.call.arguments",
        "gen_ai.tool.call.result"
      ]) {
        expect(span.attributes[key], `${span.name} ${key}`).toBeUndefined();
      }
      expect(JSON.stringify(span), span.name).not.toContain("secret");
    }

    // Tool definitions are the conventions' default, type and name only.
    for (const chat of byName(spans, "chat faux-1")) {
      expect(
        JSON.parse(String(chat.attributes["gen_ai.tool.definitions"]))
      ).toEqual([
        { type: "function", name: "lookup" },
        { type: "function", name: "broken" },
        { type: "function", name: "delegate" }
      ]);
    }
    // Structure and usage are still there: a failed tool is an error, by type only.
    for (const chat of byName(spans, "chat faux-1"))
      expect(tokens(chat)).toBeGreaterThan(0);
    expect(one(spans, "execute_tool broken")).toMatchObject({
      attributes: { "error.type": "tool_error" },
      status: { code: 2 }
    });
    expect(one(spans, "execute_tool broken").status.message).toBeUndefined();
  });

  it("records content by default and supports per-category overrides", async () => {
    const responses = () => [
      fauxAssistantMessage(fauxToolCall("broken", { query: "q" }), {
        stopReason: "toolUse"
      }),
      fauxAssistantMessage(fauxText("Answer."))
    ];
    const run = async (content: PiTracingContent) => {
      const a = await agent({
        ...content,
        responses: responses()
      });
      await a.ask("Question.");
      const spans = await a.spans();
      const chat = byName(spans, "chat faux-1")[0];
      const tool = one(spans, "execute_tool broken");
      const definitions = String(chat?.attributes["gen_ai.tool.definitions"]);
      return {
        messages: chat?.attributes["gen_ai.input.messages"] !== undefined,
        tools: definitions.includes("description"),
        toolNames: definitions.includes('"broken"'),
        toolCalls: tool.attributes["gen_ai.tool.call.arguments"] !== undefined,
        errors: tool.status.message !== undefined,
        errorInHistory: JSON.stringify(spans).includes("failed on q")
      };
    };
    expect(await run({ content: false })).toEqual({
      messages: false,
      tools: false,
      // Tool names are recorded whatever the ladder says.
      toolNames: true,
      toolCalls: false,
      errors: false,
      errorInHistory: false
    });
    expect(await run({ content: false, messages: true })).toMatchObject({
      messages: true,
      tools: false
    });
    expect(await run({ content: false, tools: true })).toMatchObject({
      messages: false,
      tools: true
    });
    expect(await run({ content: false, toolCalls: true })).toMatchObject({
      toolCalls: true,
      errors: false
    });
    expect(await run({ content: false, errors: true })).toMatchObject({
      toolCalls: false,
      errors: true
    });
    expect(await run({})).toEqual({
      messages: true,
      tools: true,
      toolNames: true,
      toolCalls: true,
      errors: true,
      errorInHistory: true
    });
    expect(await run({ errors: false })).toMatchObject({
      messages: true,
      toolCalls: true,
      errorInHistory: false,
      errors: false
    });
    expect(await run({ content: () => true, messages: false })).toMatchObject({
      messages: false,
      tools: true
    });
  });

  it("records the text of a thrown tool error as the span's status message", async () => {
    const thrower: Extension = {
      name: "thrower",
      tools: [
        {
          name: "throws",
          description: "Always throws.",
          parameters: obj({ query: str() }),
          replay: "safe",
          async execute() {
            throw new Error("Event event-missing was not found.");
          }
        } as ToolRegistration
      ]
    };
    const run = async (content: PiTracingContent) => {
      const a = await agent({
        ...content,
        extensions: [thrower],
        responses: [
          fauxAssistantMessage(fauxToolCall("throws", { query: "q" }), {
            stopReason: "toolUse"
          }),
          fauxAssistantMessage(fauxText("Done."))
        ]
      });
      await a.ask("Run it.");
      return one(await a.spans(), "execute_tool throws");
    };
    expect(
      (await run({ content: false, errors: true })).status.message
    ).toContain("Event event-missing was not found.");
    const hidden = await run({ content: false });
    expect(hidden.status.code).toBe(2);
    expect(JSON.stringify(hidden)).not.toContain("event-missing");
  });

  it("keeps a thrown tool's streamed output out of the span's status message", async () => {
    const streamer: Extension = {
      name: "streamer",
      tools: [
        {
          name: "streams",
          description: "Streams output, then throws.",
          parameters: obj({ query: str() }),
          replay: "safe",
          async execute(_args, api) {
            api.output(`patient Jane Doe\n${"x".repeat(600)}\n`);
            throw new Error("Event event-missing was not found.");
          }
        } as ToolRegistration
      ]
    };
    const a = await agent({
      content: false,
      errors: true,
      extensions: [streamer],
      responses: [
        fauxAssistantMessage(fauxToolCall("streams", { query: "q" }), {
          stopReason: "toolUse"
        }),
        fauxAssistantMessage(fauxText("Done."))
      ]
    });
    await a.ask("Run it.");
    const span = one(await a.spans(), "execute_tool streams");
    expect(span.status.message).toBe("Event event-missing was not found.");
    expect(JSON.stringify(span)).not.toContain("Jane Doe");
  });

  it("keeps opted-out tool payloads and errors out of recorded history", async () => {
    const a = await agent({
      toolCalls: false,
      errors: false,
      responses: [
        fauxAssistantMessage(
          fauxToolCall("lookup", { query: "private argument" }),
          { stopReason: "toolUse" }
        ),
        fauxAssistantMessage(
          fauxToolCall("broken", { query: "private failure" }),
          { stopReason: "toolUse" }
        ),
        fauxAssistantMessage(fauxText("Done."))
      ]
    });
    await a.ask("Run both tools.");
    const spans = await a.spans();
    expect(JSON.stringify(spans)).not.toContain("private");
    const history = String(
      byName(spans, "chat faux-1").at(-1)?.attributes["gen_ai.input.messages"]
    );
    expect(history).toContain("Run both tools.");
    expect(history).toContain("tool_call_response");
  });

  it("records system instructions as the ladder allows", async () => {
    const respond = () => [fauxAssistantMessage(fauxText("Hi."))];
    const a = await agent({ responses: respond() });
    await a.root.configure({ instructions: "Be brief." }, context);
    await a.ask("Hello.");
    const shown = one(await a.spans(), "invoke_agent test-agent");
    expect(shown.attributes["gen_ai.system_instructions"]).toContain(
      "Be brief."
    );

    const b = await agent({ systemInstructions: false, responses: respond() });
    await b.root.configure({ instructions: "Be brief." }, context);
    await b.ask("Hello.");
    for (const span of await b.spans())
      expect(span.attributes["gen_ai.system_instructions"]).toBeUndefined();
  });

  it("keeps every span of a long conversation under the backend's limit, with its newest message", async () => {
    // Each answer is long, so the history soon outgrows a span: the backend
    // would drop the chat spans of later turns whole if they carried all of
    // it. Each character is a quote, which the span's JSON escapes twice, to
    // 4 bytes: so the history outgrows the span budget while still
    // under the tokens (4 characters each) at which pi would compact it, in a
    // context window larger than the faux model's default. Each turn's spans
    // are sent before the next, as a real model's turns leave time for:
    // queued all at once, spans this size outgrow the queue.
    const turns = 8;

    const a = await agent({
      contextWindow: 1_000_000,
      responses: Array.from({ length: turns }, (_, i) =>
        fauxAssistantMessage(fauxText(`answer ${i} ${'"'.repeat(108_000)}`))
      )
    });

    for (let i = 0; i < turns; i++) {
      await a.ask(`question ${i}`);
      await a.spans();
    }
    const spans = await a.spans();

    for (const span of spans) {
      expect(backendSpanBytes(span), span.name).toBeLessThan(
        BACKEND_MAX_SPAN_BYTES
      );
    }

    const chats = byName(spans, "chat faux-1");
    expect(chats).toHaveLength(turns);

    for (const [i, chat] of chats.entries()) {
      const input: { parts: { content?: string }[] }[] = JSON.parse(
        String(chat.attributes["gen_ai.input.messages"])
      );
      expect(input.at(-1)?.parts[0]?.content).toBe(`question ${i}`);
    }

    // The last turn's history no longer fits: tool definitions were cut
    // first, then the oldest messages after the opening question went.
    const last = chats.at(-1);
    const input: { parts: { content?: string }[] }[] = JSON.parse(
      String(last?.attributes["gen_ai.input.messages"])
    );
    expect(input.length).toBeLessThan(turns * 2 - 1);
    expect(input[0]?.parts[0]?.content).toBe("question 0");
    // And says so: the messages left out were right after the opening question.
    expect(
      last?.attributes["cloudflare.agents.input.messages.omitted_index"]
    ).toBe(1);
    expect(
      last?.attributes["cloudflare.agents.input.messages.omitted_count"]
    ).toBe(turns * 2 - 1 - input.length);
    expect(
      last?.attributes["cloudflare.agents.tool.definitions.names_only"]
    ).toBe(true);
    // A chat span that fit says nothing.
    expect(
      chats[0]?.attributes["cloudflare.agents.input.messages.omitted_count"]
    ).toBeUndefined();
  });

  it("follows a ladder function that changes, in the spans written after it", async () => {
    let content = false;
    const a = await agent({
      content: () => content,
      responses: [
        fauxAssistantMessage(fauxText("Hidden.")),
        fauxAssistantMessage(fauxText("Shown."))
      ]
    });
    await a.ask("First.");
    await a.spans();
    content = true;
    await a.ask("Second.");
    const runs = byName(await a.spans(), "invoke_agent test-agent");
    expect(runs.map((run) => run.attributes["gen_ai.output.messages"])).toEqual(
      [undefined, expect.stringContaining("Shown.")]
    );
  });

  it("reports a failure with what it was doing and whose run it was, never its text, and the run goes on", async () => {
    const { seen, onError } = warnings();
    const a = await agent({
      onError,
      messages: () => {
        throw new Error("setting unreadable");
      },
      responses: [fauxAssistantMessage(fauxText("Still answered."))]
    });
    const settled = await a.ask("Hello.");
    expect(settled.status).toBe("done");
    const run = one(await a.spans(), "invoke_agent test-agent");
    expect(seen[0]).toMatchObject({
      name: "tracing_failed",
      fields: {
        operation: "messages",
        agent_id: "agent-1",
        error_type: "unexpected"
      }
    });
    expect(JSON.stringify(seen)).not.toContain("setting unreadable");
    expect(run.attributes["gen_ai.output.messages"]).toBeUndefined();
  });

  it("reports a failing attributes function once a run, and writes the run's spans without them", async () => {
    const { seen, onError } = warnings();
    const a = await agent({
      onError,
      attributes: () => {
        throw new Error("no user");
      },
      responses: [
        fauxAssistantMessage(fauxToolCall("lookup", { query: "q" }), {
          stopReason: "toolUse"
        }),
        fauxAssistantMessage(fauxText("Done."))
      ]
    });
    expect((await a.ask("Look it up.")).status).toBe("done");
    expect(await a.spans()).toHaveLength(4);
    expect(
      seen.filter((w) => w.fields.operation === "attributes")
    ).toHaveLength(1);
  });

  it("writes warnings as JSON lines on console.warn by default", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const a = await agent({
      attributes: () => {
        throw new Error("no description");
      },
      responses: [fauxAssistantMessage(fauxText("Done."))]
    });
    await a.ask("Hello.");
    await a.spans();
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
      message: "tracing_failed",
      level: "warn",
      operation: "attributes",
      error_type: "unexpected"
    });
    expect(String(warn.mock.calls[0]?.[0])).not.toContain("no description");
  });

  it("survives an onError that throws", async () => {
    const a = await agent({
      onError: () => {
        throw new Error("logger down");
      },
      messages: () => {
        throw new Error("setting unreadable");
      },
      responses: [fauxAssistantMessage(fauxText("Still answered."))]
    });
    expect((await a.ask("Hello.")).status).toBe("done");
    expect(byName(await a.spans(), "invoke_agent test-agent")).toHaveLength(1);
  });

  it("keeps no run for a request it had already admitted", async () => {
    const a = await agent({
      responses: [fauxAssistantMessage(fauxText("Once."))]
    });
    const input = {
      type: "input",
      content: "Once, please.",
      requestId: "r1"
    } as const;
    // Twice while the run is in progress, as a host that submits from two
    // places does, then once after it settled.
    const first = await a.root.submit(input, context);
    await a.root.submit(input, context);
    await first.wait(context);
    await a.harness.waitForIdle(context);
    await a.root.submit(input, context);
    const spans = await a.spans();
    expect(byName(spans, "invoke_agent test-agent")).toHaveLength(1);
    expect(openRuns(a.tracing)).toBe(0);
  });

  it("keeps no run for a run whose afterRun hooks ran after it answered", async () => {
    // pi settles the run's inputs as it answers, then runs the hooks in a
    // later phase of the same task, from the same carrier.
    const after: Extension = {
      name: "after",
      hooks: [hook(GenerationTask, { afterRun: () => undefined })]
    };
    const a = await agent({
      extensions: [after],
      responses: [fauxAssistantMessage(fauxText("Answered."))]
    });
    await a.ask("Answer, then run the hooks.");
    const run = one(await a.spans(), "invoke_agent test-agent");
    expect(run.attributes["pi.resumed"]).toBeUndefined();
    expect(openRuns(a.tracing)).toBe(0);
  });

  it("marks an aborted run, its tool call and its subagent, writing each span once", async () => {
    let started!: () => void;
    const inFlight = new Promise<void>((resolve) => (started = resolve));
    const a = await agent({
      responses: [
        fauxAssistantMessage(
          fauxToolCall("delegate", {
            agent: "researcher",
            task: "Take a while."
          }),
          { stopReason: "toolUse" }
        ),
        // The subagent's request: never answers, so only the abort ends it (as a provider does).
        (_context, options) => {
          started();
          return new Promise((_resolve, reject) => {
            options?.signal?.addEventListener(
              "abort",
              () => reject(options.signal?.reason),
              { once: true }
            );
          });
        }
      ]
    });
    const submission = await a.root.submit(
      { type: "input", content: "Delegate this." },
      context
    );
    await inFlight;
    await a.root.abort(context);
    await submission.wait(context);
    await a.harness.waitForIdle(context);
    const spans = await a.spans();

    const ids = spans.map((s) => s.spanId);
    expect(new Set(ids).size, "no span is written twice").toBe(ids.length);
    // pi doesn't report why a run ended unanswered, so an abort is the one code too.
    expect(one(spans, "invoke_agent test-agent").attributes["error.type"]).toBe(
      "pi_run_unanswered"
    );
    expect(one(spans, "execute_tool delegate").attributes["error.type"]).toBe(
      "aborted"
    );
    const child = one(spans, "invoke_agent delegate");
    expect(child.attributes["error.type"]).toBe("pi_run_unanswered");
    const cutOff = spans.filter(
      (s) => s.parentSpanId === child.spanId && s.name.startsWith("chat")
    );
    expect(cutOff.map((s) => s.attributes["error.type"])).toEqual(["aborted"]);
    expect(openRuns(a.tracing)).toBe(0);
  });

  it("marks a failed run pi_run_unanswered, with its error text as the ladder allows", async () => {
    const failing = () => [
      fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "faux failure"
      })
    ];
    const a = await agent({ responses: failing() });
    await a.ask("Fail.");
    const run = one(await a.spans(), "invoke_agent test-agent");
    expect(run.attributes["error.type"]).toBe("pi_run_unanswered");
    expect(run.status).toEqual({ code: 2, message: "faux failure" });

    const b = await agent({ errors: false, responses: failing() });
    await b.ask("Fail.");
    const quiet = one(await b.spans(), "invoke_agent test-agent");
    expect(quiet.attributes["error.type"]).toBe("pi_run_unanswered");
    expect(quiet.status).toEqual({ code: 2 });
  });
});

describe("a deferred response", () => {
  it("is a chat for the request, and one for the poll that answers, with its usage and content", async () => {
    const a = await agent({
      settings: { stream: { deferred: true } },
      // The first poll finds it pending; the second answers.
      deferred: { pollAfterMs: 0, pendingFetches: 1 },
      responses: [fauxAssistantMessage(fauxText("The real answer."))]
    });
    const settled = await a.ask("Answer when you can.");
    expect(settled.status).toBe("done");
    const spans = await a.spans();
    const run = one(spans, "invoke_agent test-agent");
    const chats = byName(spans, "chat faux-1");
    // The request, and the poll that answered; not the one that found it pending.
    expect(chats).toHaveLength(2);
    for (const chat of chats) expect(chat.parentSpanId).toBe(run.spanId);
    const [request, poll] = [...chats].sort((x, y) => x.startMs - y.startMs);
    // The request was answered with a handle, not a finish.
    expect(
      request?.attributes["gen_ai.response.finish_reasons"]
    ).toBeUndefined();
    expect(request?.attributes["gen_ai.input.messages"]).toContain(
      "Answer when you can."
    );
    expect(poll?.attributes["gen_ai.response.finish_reasons"]).toEqual([
      "stop"
    ]);
    expect(poll?.attributes["gen_ai.output.messages"]).toContain(
      "The real answer."
    );
    expect(poll && tokens(poll)).toBeGreaterThan(0);
    expect(openRuns(a.tracing)).toBe(0);
  });
});

describe("a deferred response another process polls", () => {
  it("labels the poll's chat and the run with pi's session ID", async () => {
    const storage = new LastingStorage();
    let fetchDeferred!: Models["fetchDeferred"];
    const first = await agent({
      storage,
      conversationId: undefined,
      settings: { stream: { deferred: true } },
      deferred: { pollAfterMs: 200 },
      patchModels: (models) =>
        (fetchDeferred = models.fetchDeferred.bind(models)),
      responses: [fauxAssistantMessage(fauxText("The real answer."))]
    });
    const submission = await first.root.submit(
      { type: "input", content: "Answer when you can." },
      context
    );
    // The request is answered with a handle, and the run sleeps until its poll.
    for (let i = 0; i < 100 && (await first.spans()).length === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 1));
    const before = await first.spans();
    await first.close();

    // A fresh process: its provider answers the first one's handle.
    const second = await agent({
      storage,
      conversationId: undefined,
      settings: { stream: { deferred: true } },
      patchModels: (models) => (models.fetchDeferred = fetchDeferred),
      responses: []
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    second.harness.resume();
    const settled = await second.harness.submission(submission.id, context);
    expect(await settled?.wait(context)).toMatchObject({ status: "done" });
    await second.harness.waitForIdle(context);
    const after = await second.spans();

    const id = await sessionIdOf(second.root);
    expect(
      one(before, "chat faux-1").attributes["gen_ai.conversation.id"]
    ).toBe(id);
    const run = one(after, "invoke_agent test-agent");
    expect(run.attributes["gen_ai.conversation.id"]).toBe(id);
    expect(one(after, "chat faux-1").attributes["gen_ai.conversation.id"]).toBe(
      id
    );
  });
});

describe("a conversation that doesn't run the tracing extension", () => {
  const responses = () => [
    fauxAssistantMessage(fauxToolCall("lookup", { query: "meaning" }), {
      stopReason: "toolUse"
    }),
    fauxAssistantMessage(fauxText("It is 42."))
  ];

  it("still gets whole chat spans, from pi-ai's telemetry, without content", async () => {
    const a = await agent({
      responses: responses(),
      rootExtensions: [TOOLS, DELEGATION]
    });
    expect((await a.ask("What is the meaning?")).status).toBe("done");
    const spans = await a.spans();
    const chats = byName(spans, "chat faux-1");
    expect(chats).toHaveLength(2);
    for (const chat of chats) {
      // Not the failure a request that got no answer has.
      expect(chat.status.code).toBe(0);
      expect(tokens(chat)).toBeGreaterThan(0);
      expect(chat.attributes["gen_ai.usage.output_tokens"]).toBeGreaterThan(0);
      expect(chat.attributes["gen_ai.input.messages"]).toBeUndefined();
      expect(chat.attributes["gen_ai.output.messages"]).toBeUndefined();
      expect(chat.endMs).toBeGreaterThanOrEqual(chat.startMs);
    }
    expect(
      chats.map((c) => c.attributes["gen_ai.response.finish_reasons"])
    ).toEqual([["tool_call"], ["stop"]]);
    // The tool call's span, which pi's telemetry also gives, is whole too.
    const tool = one(spans, "execute_tool lookup");
    expect(tool.status.code).toBe(0);
    expect(tool.attributes["gen_ai.tool.call.arguments"]).toBeUndefined();
  });

  it("records a tool that throws as failed", async () => {
    const throws: ToolRegistration<typeof Query> = {
      name: "throws",
      description: "Throws.",
      parameters: Query,
      replay: "safe",
      async execute() {
        throw new Error("boom");
      }
    };
    // SAFETY: pi's registration type is invariant in its parameters; erasing
    // them is how a host lists tools.
    const extension: Extension = {
      name: "throws",
      tools: [throws as ToolRegistration]
    };
    const a = await agent({
      extensions: [extension],
      rootExtensions: [extension],
      responses: [
        fauxAssistantMessage(fauxToolCall("throws", { query: "x" }), {
          stopReason: "toolUse"
        }),
        fauxAssistantMessage(fauxText("It failed."))
      ]
    });
    await a.ask("Try it.");
    const tool = one(await a.spans(), "execute_tool throws");
    expect(tool.status.code).toBe(2);
    expect(tool.attributes["error.type"]).toBe("task_failed");
  });

  it("is added to a harness-wide list of extensions, so it records content", async () => {
    const a = await agent({
      responses: responses(),
      settings: { extensions: [TOOLS, DELEGATION] }
    });
    expect((await a.ask("What is the meaning?")).status).toBe("done");
    const chats = byName(await a.spans(), "chat faux-1");
    expect(chats).toHaveLength(2);
    for (const chat of chats)
      expect(chat.attributes["gen_ai.input.messages"]).toBeDefined();
    expect(chats[1]?.attributes["gen_ai.output.messages"]).toBeDefined();
  });

  it("is added to frozen settings", async () => {
    const a = await agent({
      responses: responses(),
      settings: Object.freeze({
        extensions: Object.freeze([TOOLS, DELEGATION])
      })
    });
    expect((await a.ask("What is the meaning?")).status).toBe("done");
    const chats = byName(await a.spans(), "chat faux-1");
    expect(chats).toHaveLength(2);
    for (const chat of chats)
      expect(chat.attributes["gen_ai.input.messages"]).toBeDefined();
  });
});

describe("inputs that arrive while a run is busy", () => {
  it("keeps no run for an input steered into a running one, and records it as the run's input", async () => {
    const wait = gatedTool();
    const a = await agent({
      extensions: [wait.extension],
      responses: [
        fauxAssistantMessage(fauxToolCall("wait", { query: "x" }), {
          stopReason: "toolUse"
        }),
        fauxAssistantMessage(fauxText("first answer")),
        fauxAssistantMessage(fauxText("second answer"))
      ]
    });
    const first = await a.root.submit(
      { type: "input", content: "one" },
      context
    );
    await wait.running;
    const steered = await a.root.submit(
      { type: "input", content: "two", whenBusy: "steer" },
      context
    );
    wait.release();
    await first.wait(context);
    await steered.wait(context);
    await a.harness.waitForIdle(context);
    const spans = await a.spans();

    expect(openRuns(a.tracing)).toBe(0);
    const run = one(spans, "invoke_agent test-agent");
    const input: { role: string; parts: { content?: string }[] }[] = JSON.parse(
      String(run.attributes["gen_ai.input.messages"])
    );
    expect(input.map((m) => m.parts[0]?.content)).toEqual(["one", "two"]);
    expect(new Set(spans.map((s) => s.traceId)).size).toBe(1);
  });

  it("doesn't end a run at a write placed at its tool round", async () => {
    const wait = gatedTool();
    const a = await agent({
      extensions: [wait.extension],
      responses: [
        fauxAssistantMessage(fauxToolCall("wait", { query: "x" }), {
          stopReason: "toolUse"
        }),
        fauxAssistantMessage(fauxText("final answer"))
      ]
    });
    const first = await a.root.submit(
      { type: "input", content: "one" },
      context
    );
    await wait.running;
    await a.root.submit(
      {
        type: "write",
        entry: {
          kind: "note",
          model: [
            {
              role: "user",
              content: [{ type: "text", text: "a note" }],
              timestamp: 0
            }
          ]
        }
      },
      context
    );
    wait.release();
    await first.wait(context);
    await a.harness.waitForIdle(context);
    const spans = await a.spans();

    expect(openRuns(a.tracing)).toBe(0);
    const run = one(spans, "invoke_agent test-agent");
    expect(String(run.attributes["gen_ai.output.messages"])).toContain(
      "final answer"
    );
    expect(
      spans.filter((s) => s.name.startsWith("chat")).map((s) => s.parentSpanId)
    ).toEqual([run.spanId, run.spanId]);
  });

  it("traces a steered input the run didn't take before it ended as a run of its own", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const requesting = new Promise<void>((resolve) => (started = resolve));
    const a = await agent({
      responses: [
        // The first run's only request: it answers, with no tool round to take the steer.
        async () => {
          started();
          await gate;
          return fauxAssistantMessage(fauxText("first answer"));
        },
        fauxAssistantMessage(fauxText("second answer"))
      ]
    });
    const first = await a.root.submit(
      { type: "input", content: "one" },
      context
    );
    await requesting;
    const steered = await a.root.submit(
      { type: "input", content: "two", whenBusy: "steer" },
      context
    );
    release();
    await first.wait(context);
    await steered.wait(context);
    await a.harness.waitForIdle(context);
    const runs = byName(await a.spans(), "invoke_agent test-agent");

    expect(openRuns(a.tracing)).toBe(0);
    expect(runs).toHaveLength(2);
    expect(runs.map((run) => run.attributes["gen_ai.input.messages"])).toEqual([
      expect.stringContaining('"one"'),
      expect.stringContaining('"two"')
    ]);
  });

  it("traces a queued follow-up as its own run, in its own trace", async () => {
    const wait = gatedTool();
    const a = await agent({
      extensions: [wait.extension],
      responses: [
        fauxAssistantMessage(fauxToolCall("wait", { query: "x" }), {
          stopReason: "toolUse"
        }),
        fauxAssistantMessage(fauxText("first answer")),
        fauxAssistantMessage(fauxText("second answer"))
      ]
    });
    const first = await a.root.submit(
      { type: "input", content: "one" },
      context
    );
    await wait.running;
    const queued = await a.root.submit(
      { type: "input", content: "two", whenBusy: "followUp" },
      context
    );
    wait.release();
    await first.wait(context);
    await queued.wait(context);
    await a.harness.waitForIdle(context);
    const runs = byName(await a.spans(), "invoke_agent test-agent");

    expect(openRuns(a.tracing)).toBe(0);
    expect(runs).toHaveLength(2);
    expect(new Set(runs.map((run) => run.traceId)).size).toBe(2);
  });

  it("keeps no run for a queued follow-up the run's abort withdrew", async () => {
    const wait = gatedTool();
    const a = await agent({
      extensions: [wait.extension],
      responses: [
        fauxAssistantMessage(fauxToolCall("wait", { query: "x" }), {
          stopReason: "toolUse"
        })
      ]
    });
    const first = await a.root.submit(
      { type: "input", content: "one" },
      context
    );
    await wait.running;
    const queued = await a.root.submit(
      { type: "input", content: "two", whenBusy: "followUp" },
      context
    );
    await a.root.abort(context);
    await first.wait(context);
    expect((await queued.wait(context)).status).toBe("unanswered");
    await a.harness.waitForIdle(context);
    expect(byName(await a.spans(), "invoke_agent test-agent")).toHaveLength(1);
    expect(openRuns(a.tracing)).toBe(0);
  });

  it("holds a bounded number of queued runs", async () => {
    const wait = gatedTool();
    const a = await agent({
      extensions: [wait.extension],
      responses: [
        fauxAssistantMessage(fauxToolCall("wait", { query: "x" }), {
          stopReason: "toolUse"
        })
      ]
    });
    const first = await a.root.submit(
      { type: "input", content: "one" },
      context
    );
    await wait.running;
    for (let i = 0; i < MAX_QUEUED_RUNS + 10; i++)
      await a.root.submit(
        { type: "input", content: `queued ${i}`, whenBusy: "followUp" },
        context
      );
    // The running run, and the newest queued ones.
    expect(openRuns(a.tracing)).toBe(1 + MAX_QUEUED_RUNS);
    await a.root.abort(context);
    await first.wait(context);
    await a.harness.waitForIdle(context);
  });

  it("holds a bounded number of runs admitted in commits that failed", async () => {
    const a = await agent({ responses: [] });
    // pi reports the admission before the caller's commit is stored: these
    // runs are never stored, started or settled.
    for (let i = 0; i < MAX_QUEUED_RUNS + 10; i++)
      await expect(
        a.root.commit(async (tx) => {
          await a.root.admit(tx, { type: "input", content: `lost ${i}` });
          throw new Error("the caller's commit fails");
        }, context)
      ).rejects.toThrow("the caller's commit fails");
    await a.harness.waitForIdle(context);
    expect(await a.spans()).toEqual([]);
    expect(openRuns(a.tracing)).toBe(MAX_QUEUED_RUNS);
  });
});

describe("one tracing behind several storages", () => {
  // Each storage numbers its submissions and tasks from the start, so two
  // harnesses doing the same work use the same numbers.
  const lookupThenAnswer = () => [
    fauxAssistantMessage(fauxToolCall("lookup", { query: "x" }), {
      stopReason: "toolUse"
    }),
    fauxAssistantMessage(fauxText("Found."))
  ];

  it("traces each storage's tool calls, though their task numbers are the same", async () => {
    const a = await agent({ responses: lookupThenAnswer() });
    await a.ask("Look it up.");
    const b = await agent({ sameTracer: a, responses: lookupThenAnswer() });
    await b.ask("Look it up.");
    const spans = await b.spans();
    expect(byName(spans, "invoke_agent test-agent")).toHaveLength(2);
    const tools = byName(spans, "execute_tool lookup");
    expect(tools).toHaveLength(2);
    expect(tools[0]?.attributes["pi.task.id"]).toBe(
      tools[1]?.attributes["pi.task.id"]
    );
    expect(openRuns(a.tracing)).toBe(0);
  });

  it("keeps a run of one storage when another settles a submission of the same number", async () => {
    // Both storages' runs are busy at once, under the same submission number.
    const waitA = gatedTool();
    const waitB = gatedTool();
    const busyResponses = () => [
      fauxAssistantMessage(fauxToolCall("wait", { query: "x" }), {
        stopReason: "toolUse"
      }),
      fauxAssistantMessage(fauxText("Waited."))
    ];
    const a = await agent({
      extensions: [waitA.extension],
      responses: busyResponses()
    });
    const b = await agent({
      sameTracer: a,
      extensions: [waitB.extension],
      responses: busyResponses()
    });
    const inA = await a.root.submit(
      { type: "input", content: "Wait." },
      context
    );
    await waitA.running;
    const inB = await b.root.submit(
      { type: "input", content: "Wait." },
      context
    );
    await waitB.running;
    // A's run settles first; B's must still be traced.
    waitA.release();
    await inA.wait(context);
    await a.harness.waitForIdle(context);
    waitB.release();
    await inB.wait(context);
    await b.harness.waitForIdle(context);
    const runs = byName(await b.spans(), "invoke_agent test-agent");
    expect(runs).toHaveLength(2);
    expect(openRuns(a.tracing)).toBe(0);
  });
});

const Lookup = obj({ query: str() });

/**
 * A tool that runs a program, as codemode does: it calls other tools as
 * nested calls. Given `deep:<query>`, it runs itself again as a nested call
 * with `<query>`, one level down; otherwise it calls `lookup` twice.
 */
const programTool: ToolRegistration<typeof Lookup> = {
  name: "program",
  description: "Run a program.",
  parameters: Lookup,
  replay: "safe",
  async execute({ query }, api, ctx) {
    if (query.startsWith("deep:")) {
      await api.executeTool("program", { query: query.slice(5) }, ctx);
      return { output: [{ type: "text", text: "ran" }] };
    }
    await api.executeTool("lookup", { query: `${query} 1` }, ctx);
    await api.executeTool("lookup", { query: `${query} 2` }, ctx);
    return { output: [{ type: "text", text: "ran" }] };
  }
};

/** `program`, for the harness. */
const PROGRAM: Extension = {
  name: "program",
  // SAFETY: as in `gatedTool`, erasing the parameters is how a host lists tools.
  tools: [programTool as ToolRegistration]
};

describe("a tool call a restart interrupted", () => {
  function slowTool(gate: { hang: boolean; started: () => void }): Extension {
    const slow: ToolRegistration<typeof Lookup> = {
      name: "slow",
      description: "Takes a while.",
      parameters: Lookup,
      replay: "unsafe",
      async execute(_args, _api, ctx) {
        if (gate.hang) {
          gate.started();
          await new Promise((_resolve, reject) =>
            ctx.abortSignal?.addEventListener(
              "abort",
              () => reject(ctx.abortSignal?.reason),
              { once: true }
            )
          );
        }
        return { output: [{ type: "text", text: "done" }] };
      }
    };
    // SAFETY: as in `gatedTool`, erasing the parameters is how a host lists tools.
    return { name: "slow", tools: [slow as ToolRegistration] };
  }

  it("records the call's arguments in the process that ends a call a restart interrupted", async () => {
    const storage = new LastingStorage();
    let started!: () => void;
    const inFlight = new Promise<void>((resolve) => (started = resolve));
    const gate = { hang: true, started: () => started() };

    const first = await openTestAgent({
      storage,
      extensions: [slowTool(gate)],
      responses: [
        fauxAssistantMessage(fauxToolCall("slow", { query: "it" }), {
          stopReason: "toolUse"
        })
      ]
    });
    await first.root.submit({ type: "input", content: "Wait." }, context);
    await inFlight;
    await first.close();
    gate.hang = false;
    // So the reopen is a later millisecond than the task's creation.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const reopened = Date.now();

    // The second process runs no `beforeTool` for the call: it learns the
    // call from `afterTool`, with nothing kept from the first.
    const second = await openTestAgent({
      storage,
      extensions: [slowTool(gate)],
      responses: [fauxAssistantMessage(fauxText("Done."))]
    });
    open.push(second);
    await second.harness.waitForIdle(context);
    const tool = one(await second.spans(), "execute_tool slow");
    expect(tool.attributes).toMatchObject({
      "gen_ai.tool.name": "slow",
      "pi.resumed": true,
      "gen_ai.tool.call.arguments": '{"query":"it"}'
    });
    // It starts when the first process created the task, from its carrier.
    expect(tool.startMs).toBeLessThan(reopened);
  });

  it("reports pi's session ID in the process that ends a call a restart interrupted", async () => {
    const storage = new LastingStorage();
    let started!: () => void;
    const inFlight = new Promise<void>((resolve) => (started = resolve));
    const gate = { hang: true, started: () => started() };
    const first = await openTestAgent({
      storage,
      conversationId: undefined,
      extensions: [slowTool(gate)],
      responses: [
        fauxAssistantMessage(fauxToolCall("slow", { query: "it" }), {
          stopReason: "toolUse"
        })
      ]
    });
    await first.root.submit({ type: "input", content: "Wait." }, context);
    await inFlight;
    await first.close();
    gate.hang = false;

    // Nothing kept from the first process: the second reads pi's ID itself.
    const second = await openTestAgent({
      storage,
      conversationId: undefined,
      extensions: [slowTool(gate)],
      responses: [fauxAssistantMessage(fauxText("Done."))]
    });
    open.push(second);
    await second.harness.waitForIdle(context);
    const spans = await second.spans();
    const session = await sessionIdOf(second.root);
    expect(
      one(spans, "execute_tool slow").attributes["gen_ai.conversation.id"]
    ).toBe(session);
    expect(
      one(spans, "invoke_agent test-agent").attributes["gen_ai.conversation.id"]
    ).toBe(session);
  });
});

describe("nested calls", () => {
  it("nest under the tool that made them, at any depth", async () => {
    const a = await agent({
      extensions: [PROGRAM],
      responses: [
        fauxAssistantMessage(
          fauxToolCall("program", { query: "deep:orders" }),
          { stopReason: "toolUse" }
        ),
        fauxAssistantMessage(fauxText("Done."))
      ]
    });
    await a.ask("Run it.");
    const spans = await a.spans();
    const root = one(spans, "invoke_agent test-agent");
    const programs = byName(spans, "execute_tool program");
    const lookups = byName(spans, "execute_tool lookup");
    const callId = (span: ExportedSpan) =>
      String(span.attributes["gen_ai.tool.call.id"]);
    // The model's call, its nested call (`/1`), and that one's two (`/1/1`, `/1/2`).
    const outer = programs.find((span) => !callId(span).includes("/"));
    const inner = programs.find((span) => callId(span).includes("/"));
    expect(programs).toHaveLength(2);
    expect(lookups).toHaveLength(2);
    expect(outer?.parentSpanId).toBe(root.spanId);
    expect(inner?.parentSpanId).toBe(outer?.spanId);
    for (const lookup of lookups)
      expect(lookup.parentSpanId).toBe(inner?.spanId);
    // The model's requests are still the run's.
    for (const chat of byName(spans, "chat faux-1"))
      expect(chat.parentSpanId).toBe(root.spanId);
  });
});

describe("a run that outlives its process", () => {
  it("keeps a nested call under the tool that made it, when a restart interrupts it", async () => {
    const storage = new LastingStorage();

    // `wait` hangs in the first process until it closes, and returns in the second.
    let hang = true;
    let waiting!: () => void;
    const started = new Promise<void>((resolve) => (waiting = resolve));

    const waitTool: ToolRegistration<typeof Lookup> = {
      name: "wait",
      description: "Wait for something.",
      parameters: Lookup,
      replay: "safe",
      async execute(_args, _api, ctx) {
        if (hang) {
          waiting();
          await new Promise((_resolve, reject) =>
            ctx.abortSignal?.addEventListener(
              "abort",
              () => reject(ctx.abortSignal?.reason),
              { once: true }
            )
          );
        }
        return { output: [{ type: "text", text: "waited" }] };
      }
    };

    const caller: ToolRegistration<typeof Lookup> = {
      name: "program",
      description: "Run a program.",
      parameters: Lookup,
      replay: "safe",
      async execute(_args, api, ctx) {
        await api.executeTool("wait", { query: "it" }, ctx);
        return { output: [{ type: "text", text: "ran" }] };
      }
    };

    const extensions: Extension[] = [
      // SAFETY: as in `gatedTool`, erasing the parameters is how a host lists tools.
      {
        name: "program",
        tools: [caller as ToolRegistration, waitTool as ToolRegistration]
      }
    ];

    const first = await openTestAgent({
      storage,
      extensions,
      responses: [
        fauxAssistantMessage(fauxToolCall("program", { query: "run" }), {
          stopReason: "toolUse"
        })
      ]
    });
    await first.root.submit({ type: "input", content: "Run it." }, context);
    await started;
    await first.close();
    const before = await first.spans();
    hang = false;

    const second = await openTestAgent({
      storage,
      extensions,
      responses: [fauxAssistantMessage(fauxText("Done."))]
    });
    open.push(second);
    await second.harness.waitForIdle(context);

    const spans = [...before, ...(await second.spans())];
    const ids = spans.map((s) => s.spanId);
    const root = one(spans, "invoke_agent test-agent");
    const program = one(spans, "execute_tool program");
    const wait = one(spans, "execute_tool wait");
    expect(new Set(ids).size, "no span is written twice").toBe(ids.length);
    expect(wait.attributes["pi.resumed"], "the second process ran it").toBe(
      true
    );
    expect(program.parentSpanId).toBe(root.spanId);
    expect(wait.parentSpanId).toBe(program.spanId);
    expect(openRuns(second.tracing)).toBe(0);
  });

  it("doesn't mark a call aborted that a close interrupted and the same tracer saw finish", async () => {
    const storage = new LastingStorage();
    // `wait` hangs until its harness closes, then returns once reopened.
    let hang = true;
    let waiting!: () => void;
    const started = new Promise<void>((resolve) => (waiting = resolve));
    const waitTool: ToolRegistration<typeof Lookup> = {
      name: "wait",
      description: "Wait for something.",
      parameters: Lookup,
      replay: "safe",
      async execute(_args, _api, ctx) {
        if (hang) {
          waiting();
          await new Promise((_resolve, reject) =>
            ctx.abortSignal?.addEventListener(
              "abort",
              () => reject(ctx.abortSignal?.reason),
              { once: true }
            )
          );
        }
        return { output: [{ type: "text", text: "waited" }] };
      }
    };
    const extensions: Extension[] = [
      // SAFETY: as in `gatedTool`, erasing the parameters is how a host lists tools.
      { name: "wait", tools: [waitTool as ToolRegistration] }
    ];

    const first = await openTestAgent({
      storage,
      extensions,
      responses: [
        fauxAssistantMessage(fauxToolCall("wait", { query: "it" }), {
          stopReason: "toolUse"
        })
      ]
    });
    await first.root.submit(
      { type: "input", content: "Wait for it." },
      context
    );
    await started;
    // pi closes, as it does on a storage error, and opens again in the same
    // isolate, with the same tracer (as PiHarness keeps it).
    await first.close();
    hang = false;
    const second = await agent({
      storage,
      extensions,
      sameTracer: first,
      responses: [fauxAssistantMessage(fauxText("Done."))]
    });
    await second.harness.waitForIdle(context);

    const spans = await second.spans();
    // The run answered.
    const run = one(spans, "invoke_agent test-agent");
    expect(run.attributes["error.type"]).toBeUndefined();
    const tool = one(spans, "execute_tool wait");
    expect(tool.attributes["error.type"]).toBeUndefined();
    expect(tool.status.code).toBe(0);
    expect(tool.attributes["gen_ai.tool.call.result"]).toContain("waited");
    expect(tool.attributes["pi.resumed"]).toBe(true);
    expect(openRuns(second.tracing)).toBe(0);
  });

  it("is one trace: the run and the interrupted tool call are written once, across processes", async () => {
    const storage = new LastingStorage();

    // Process 1: the parent asks a subagent, whose request is in flight when the process goes away.
    let started!: () => void;
    const inFlight = new Promise<void>((resolve) => (started = resolve));
    const first = await openTestAgent({
      storage,
      agentName: (run) => (run.parent ? "subagent" : "main"),
      responses: [
        fauxAssistantMessage(
          fauxToolCall("delegate", { agent: "researcher", task: "Find it." }),
          { stopReason: "toolUse" }
        ),
        (_context, options) => {
          started();
          return new Promise((_resolve, reject) => {
            options?.signal?.addEventListener(
              "abort",
              () => reject(options.signal?.reason),
              { once: true }
            );
          });
        }
      ]
    });
    await first.root.submit(
      { type: "input", content: "Delegate this." },
      context
    );
    await inFlight;
    await first.close();
    const before = await first.spans();

    // Process 2: same storage, a new tracer. pi resumes the run.
    // Its agentName would name everything "main": a resumed run's name comes
    // from its carrier, and isn't asked again.
    const second = await openTestAgent({
      storage,
      agentName: () => "main",
      responses: [
        fauxAssistantMessage(fauxText("Found.")),
        fauxAssistantMessage(fauxText("The researcher found it."))
      ]
    });
    open.push(second);
    await second.harness.waitForIdle(context);
    const after = await second.spans();
    const spans = [...before, ...after];

    expect(new Set(spans.map((s) => s.traceId)).size, "one trace").toBe(1);
    const ids = spans.map((s) => s.spanId);
    expect(new Set(ids).size, "no span is written twice").toBe(ids.length);

    const root = one(spans, "invoke_agent main");
    const tool = one(spans, "execute_tool delegate");
    const child = one(spans, "invoke_agent subagent");
    // Process 1 wrote what ended in it: the parent's request, and the subagent's, cut off by the shutdown.
    expect(
      before.map((s) => `${s.name} ${s.attributes["error.type"] ?? "ok"}`)
    ).toEqual(["chat faux-1 ok", "chat faux-1 aborted"]);
    expect(root.attributes["pi.resumed"]).toBe(true);
    expect(tool.parentSpanId).toBe(root.spanId);
    expect(child.parentSpanId).toBe(tool.spanId);
    expect(tool.startMs).toBeLessThanOrEqual(child.startMs); // the tool keeps its first start
    expect(root.startMs).toBeLessThanOrEqual(before[0]?.startMs ?? 0); // so does the run

    // The run's requests from both processes are under it, each with its usage.
    const rootChats = spans.filter(
      (s) => s.parentSpanId === root.spanId && s.name.startsWith("chat")
    );
    expect(rootChats).toHaveLength(2);
    for (const chat of rootChats) expect(tokens(chat)).toBeGreaterThan(0);
    expect(root.attributes["gen_ai.usage.input_tokens"]).toBeUndefined();
    expect(tool.attributes["error.type"]).toBeUndefined();
    expect(openRuns(second.tracing)).toBe(0);
  });

  it("writes a tool call pi's scheduler ends after a crash cut off its abort, in the process that ends it", async () => {
    // A tool call parks. Aborting it runs its abort handler, which cancels
    // the parked work; the cancel hangs, and the process crashes while it
    // does. With `restartLimit: 1`, the next process's scheduler ends the
    // call itself, outside any of its phases.
    let parked!: () => void;
    const isParked = new Promise<void>((resolve) => (parked = resolve));
    let cancelling!: () => void;
    const inAbort = new Promise<void>((resolve) => (cancelling = resolve));
    const park: ToolRegistration<typeof Query> = {
      name: "park",
      description: "Parks.",
      parameters: Query,
      replay: "safe",
      async execute() {
        parked();
        return { kind: "sleep", until: Date.now() + 600_000 };
      },
      cancel() {
        cancelling();
        return new Promise<void>(() => {});
      }
    };
    // SAFETY: pi's registration type is invariant in its parameters; erasing
    // them is how a host lists tools.
    const extension: Extension = {
      name: "park",
      tools: [park as ToolRegistration]
    };
    const settings = { restartLimit: 1 } as const;
    const storage = new LastingStorage();
    // Not closed: its abort handler never returns, as a crashed process's.
    const first = await openTestAgent({
      storage,
      settings,
      extensions: [extension],
      responses: [
        fauxAssistantMessage(fauxToolCall("park", { query: "x" }), {
          stopReason: "toolUse"
        })
      ]
    });
    await first.root.submit({ type: "input", content: "Park it." }, context);
    await isParked;
    // Let the park commit.
    await new Promise((resolve) => setTimeout(resolve, 20));
    void first.root.abort(context).catch(() => {});
    await inAbort;
    const crashed = storage.crashed();
    const before = await first.spans();

    const second = await agent({
      storage: crashed,
      settings,
      extensions: [extension],
      responses: []
    });
    second.harness.resume();
    await second.harness.waitForIdle(context);
    const after = await second.spans();

    const spans = [...before, ...after];
    const run = one(spans, "invoke_agent test-agent");
    // Its name is in the transcript, and this process didn't see the call.
    const tool = one(spans, "execute_tool");
    expect(after).toContain(tool);
    expect(tool.attributes["gen_ai.tool.call.id"]).toEqual(expect.any(String));
    expect(tool.parentSpanId).toBe(run.spanId);
    expect(tool.status.code).toBe(2);
    expect(tool.attributes["error.type"]).toBe("task_faulted");
    expect(tool.startMs).toBeLessThanOrEqual(tool.endMs);
    expect(openRuns(second.tracing)).toBe(0);
  });

  it("writes a run pi's scheduler ends after a crash cut off its abort, in the process that ends it", async () => {
    // A deferred response sleeps until its poll. Aborting it runs the abort
    // handler, which cancels the response; the cancel hangs, and the process
    // crashes while it does. With `restartLimit: 1`, the next process's
    // scheduler ends the run itself, outside any of the run's phases.
    let cancelling!: () => void;
    const inAbort = new Promise<void>((resolve) => (cancelling = resolve));
    const settings = { stream: { deferred: true }, restartLimit: 1 } as const;
    const storage = new LastingStorage();
    // Not closed: its abort handler never returns, as a crashed process's.
    const first = await openTestAgent({
      storage,
      settings,
      deferred: { pollAfterMs: 600_000 },
      patchModels: (models) => {
        models.cancelDeferred = () => {
          cancelling();
          return new Promise<void>(() => {});
        };
      },
      responses: [fauxAssistantMessage(fauxText("Too late."))]
    });
    const submission = await first.root.submit(
      { type: "input", content: "Answer later." },
      context
    );
    // The request is answered with a handle, and the run sleeps until its poll.
    for (let i = 0; i < 100 && (await first.spans()).length === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 1));
    void first.root.abort(context).catch(() => {});
    await inAbort;
    const crashed = storage.crashed();
    const before = await first.spans();

    const second = await agent({ storage: crashed, settings, responses: [] });
    second.harness.resume();
    await second.harness.waitForIdle(context);
    const after = await second.spans();

    // pi's scheduler ended it: the abort handler was cut off.
    const settled = await second.harness.submission(submission.id, context);
    expect(await settled?.status(context)).toMatchObject({
      status: "unanswered",
      reason: "aborted"
    });
    const spans = [...before, ...after];
    const run = one(spans, "invoke_agent test-agent");
    expect(after).toContain(run);
    expect(run.attributes["error.type"]).toBe("pi_run_unanswered");
    expect(run.attributes["pi.resumed"]).toBe(true);
    // The first process's request is under it.
    expect(one(before, "chat faux-1").parentSpanId).toBe(run.spanId);
    expect(openRuns(second.tracing)).toBe(0);
  });
});
