/**
 * A real pi-durable harness for tests: in-memory storage, the faux model
 * provider with scripted responses, generic tools, and tracing exported to a
 * `memoryExporter()`. Nothing here is specific to any one agent.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type FauxResponseStep, fauxProvider } from "@earendil-works/pi-ai";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import {
  configure,
  createRegistry,
  defineTask,
  type EntryRecord,
  type ConversationId,
  type Extension,
  Harness,
  type HarnessSettings,
  MemoryStorage,
  type Storage,
  type ToolRegistration
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import type { TelemetryContext } from "@earendil-works/pi-telemetry";
import {
  type ExportedSpan,
  type MemoryExporter,
  memoryExporter,
  type OTLPSink,
  piTracing,
  type PiTracing,
  type PiTracingOptions
} from "../index";
import { tracerOf } from "../tracer";

export const context = BACKGROUND_CONTEXT;

const Lookup = obj({ query: str() });

/** A read-only tool: answers `{ query, answer }`. */
export const lookupTool: ToolRegistration<typeof Lookup> = {
  name: "lookup",
  description: "Look something up.",
  parameters: Lookup,
  replay: "safe",
  async execute({ query }) {
    return {
      output: [{ type: "text", text: JSON.stringify({ query, answer: 42 }) }]
    };
  }
};

/** A tool that fails, quoting what it was given, as tools' errors can. */
export const brokenTool: ToolRegistration<typeof Lookup> = {
  name: "broken",
  description: "Always fails.",
  parameters: Lookup,
  replay: "safe",
  async execute({ query }) {
    return {
      output: [{ type: "text", text: `failed on ${query}` }],
      isError: true
    };
  }
};

const Delegate = obj({ agent: str(), task: str() });
const DELEGATION_TOOLS: ToolRegistration[] = [];
export const DELEGATION: Extension = {
  name: "delegation",
  tools: DELEGATION_TOOLS
};

function textOf(entry: EntryRecord | undefined): string {
  const content = entry?.model?.[0]?.content;
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

/** pi's subagent pattern: a child conversation owned by the tool call, answering `task`. */
export const delegateTool: ToolRegistration<typeof Delegate> = {
  name: "delegate",
  description: "Hand a task to another agent.",
  parameters: Delegate,
  replay: "safe",
  async execute({ agent, task }, api, ctx) {
    const child = await api.commit(async (tx) => {
      const existing = (
        await tx.scanConversations({ ownerTaskId: api.taskId }, 1)
      ).items[0];
      if (existing) return existing.id;
      const created = await tx.createConversation({
        ownership: { kind: "task", taskId: api.taskId }
      });
      await configure(tx, created.id, {
        instructions: `You are ${agent}.`,
        extensions: { remove: [DELEGATION] }
      });
      return created.id;
    }, ctx);
    const handle = await api.conversation(child, ctx);
    if (!handle) throw new Error("child conversation is gone");
    const submission = await handle.submit(
      { type: "input", content: task, requestId: `delegate:${api.taskId}` },
      ctx
    );
    const settled = await submission.wait(ctx);
    if (settled.status !== "done" || settled.answer === undefined) {
      return { output: [{ type: "text", text: "no answer" }], isError: true };
    }
    const answer = settled.answer;
    const entry = await api.commit((tx) => tx.entry(answer), ctx);
    return { output: [{ type: "text", text: textOf(entry) }] };
  }
};

// SAFETY: pi's registration type is invariant in its parameters; erasing
// them is how a host lists tools, and pi validates each call's arguments
// against the tool's own schema.
export const TOOLS: Extension = {
  name: "tools",
  tools: [lookupTool as ToolRegistration, brokenTool as ToolRegistration]
};
// SAFETY: as for TOOLS above.
DELEGATION_TOOLS.push(delegateTool as ToolRegistration);

/**
 * pi's persistent-subagent pattern (its example 22), cut down: a tool
 * creates a child conversation and a reporter task, then returns. The
 * reporter, not the tool, messages the child, then reports the child's
 * answer back to the parent's conversation as an input of its own.
 */
const Reporter = defineTask<
  { child: ConversationId; task: string },
  { phase: "send" },
  null
>({
  name: "test.reporter",
  version: 1,
  initial: () => ({ phase: "send" }),
  phases: {
    send: async (task, runtime, ctx) => {
      const child = await runtime.conversation(task.input.child, ctx);
      if (!child) throw new Error("child conversation is gone");
      const sent = await child.submit(
        {
          type: "input",
          content: task.input.task,
          requestId: `message:${runtime.taskId}`
        },
        ctx
      );
      const settled = await sent.wait(ctx);
      const parent = await runtime.conversation(runtime.conversationId, ctx);
      await parent?.submit(
        {
          type: "input",
          content: `The child answered: ${settled.status}.`,
          requestId: `report:${runtime.taskId}`
        },
        ctx
      );
      await runtime.commit(
        () => ({
          status: "terminal",
          outcome: { status: "completed", result: null }
        }),
        ctx
      );
    }
  },
  abort: (_task, runtime, ctx) =>
    runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted" } }),
      ctx
    )
});

const Spawn = obj({ task: str() });
const SPAWN_TOOLS: ToolRegistration[] = [];
export const SPAWN: Extension = {
  name: "spawn",
  tools: SPAWN_TOOLS,
  tasks: [Reporter]
};

/** Creates a child conversation it owns, and a reporter task that messages it; returns at once. */
const spawnTool: ToolRegistration<typeof Spawn> = {
  name: "spawn",
  description: "Start a persistent helper on a task.",
  parameters: Spawn,
  replay: "safe",
  async execute({ task }, api, ctx) {
    const child = await api.commit(async (tx) => {
      const existing = (
        await tx.scanConversations({ ownerTaskId: api.taskId }, 1)
      ).items[0];
      if (existing) return existing.id;
      const created = await tx.createConversation({
        ownership: { kind: "task", taskId: api.taskId }
      });
      await configure(tx, created.id, { extensions: { remove: [SPAWN] } });
      return created.id;
    }, ctx);
    await api.createTask(
      Reporter,
      { child, task },
      { ownership: { kind: "conversation" }, key: "reporter" },
      ctx
    );
    return { output: [{ type: "text", text: "Spawned." }] };
  }
};
// SAFETY: as for TOOLS above.
SPAWN_TOOLS.push(spawnTool as ToolRegistration);

/** Storage that outlives its process, as a Durable Object's does: closing a harness keeps it. */
export class LastingStorage extends MemoryStorage {
  override async close(): Promise<void> {}

  /**
   * The storage as a crash leaves it: what is stored now, for another
   * process to open, while this one's harness runs on (it is never closed).
   */
  crashed(): LastingStorage {
    const copy = new LastingStorage();
    // SAFETY: MemoryStorage keeps its state in private fields of plain data
    // (Maps, arrays, numbers); a structured clone of them is the same store.
    const from = this as unknown as Record<string, unknown>;
    const to = copy as unknown as Record<string, unknown>;
    for (const key of ["state", "nextId", "nextSeq"])
      to[key] = structuredClone(from[key]);
    return copy;
  }
}

export type TestAgentOptions = Partial<PiTracingOptions> & {
  responses: FauxResponseStep[];
  /** Shared across "processes", as a Durable Object's storage is. */
  storage?: Storage;
  /** More tools for the agent, beside `lookup`, `broken` and `delegate`. */
  extensions?: Extension[];
  /** The faux model's context window, in tokens; pi compacts a history that nears it. */
  contextWindow?: number;
  /**
   * How the faux provider answers deferred requests (`settings.stream.deferred`):
   * after how long pi polls, and how many polls find it still pending.
   */
  deferred?: { pollAfterMs?: number; pendingFetches?: number };
  /** Change the models pi is given, such as a provider call that hangs. */
  patchModels?: (models: Models) => void;
  /** A telemetry adapter the host already passes pi. */
  telemetry?: TelemetryContext;
  /** `Harness.open`'s settings. */
  settings?: HarnessSettings;
  /** The extensions the root conversation selects, by an explicit list. */
  rootExtensions?: readonly Extension[];
  /** Wire tracing's telemetry and extension by hand, rather than through `instrument`. */
  byHand?: boolean;
  /**
   * Another agent's tracing and exporter, kept for this one: a harness
   * reopened in the same isolate, as `PiHarness` reopens pi after it closes
   * on a storage error.
   */
  sameTracer?: {
    readonly tracing: PiTracing;
    readonly exporter: MemoryExporter;
  };
};

/** Open a harness traced to a memory exporter, with the faux model answering `responses` in order. */
export async function openTestAgent(options: TestAgentOptions) {
  const faux = fauxProvider({
    ...(options.contextWindow === undefined
      ? {}
      : { models: [{ id: "faux-1", contextWindow: options.contextWindow }] }),
    ...(options.deferred === undefined ? {} : { deferred: options.deferred })
  });
  faux.setResponses(options.responses);
  const models = createModels();
  models.setProvider(faux.provider);
  options.patchModels?.(models);
  const memory = options.sameTracer?.exporter ?? memoryExporter();
  const exporter: OTLPSink = options.exporter ?? memory;
  const tracing =
    options.sameTracer?.tracing ??
    piTracing({
      agentName: "test-agent",
      conversationId: "chat-1",
      agentId: "agent-1",
      // Content is off by default; most tests check it, so they ask for it.
      // Set `content` to `undefined` for the default.
      content: true,
      ...options,
      exporter
    });
  const registry = createRegistry();
  registry.install(TOOLS);
  registry.install(DELEGATION);
  for (const extension of options.extensions ?? []) registry.install(extension);
  const storage = options.storage ?? new MemoryStorage();
  const harnessOptions = {
    models,
    registry,
    ...(options.telemetry ? { telemetry: options.telemetry } : {}),
    ...(options.settings ? { settings: options.settings } : {})
  };
  if (options.byHand) registry.install(tracing.extension);
  const harness = await Harness.open(
    storage,
    options.byHand
      ? { ...harnessOptions, telemetry: tracing.telemetry }
      : tracing.instrument(harnessOptions),
    context
  );
  tracing.observe(harness);
  const model = faux.getModel();
  const root = await harness.root(context, {
    agent: {
      model: { provider: model.provider, modelId: model.id },
      ...(options.rootExtensions ? { extensions: options.rootExtensions } : {})
    }
  });

  return {
    harness,
    root,
    exporter: memory,
    tracing,
    registry,
    storage,
    /** Submit `content`, wait until it settles, then until pi has finished all work (the run's spans end). */
    async ask(content: string) {
      const submission = await root.submit({ type: "input", content }, context);
      const settled = await submission.wait(context);
      await harness.waitForIdle(context);
      return settled;
    },
    /** Every span exported so far. */
    async spans(): Promise<ExportedSpan[]> {
      // pi reports idle as its last phase returns; the run's span is written just after.
      await new Promise((resolve) => setTimeout(resolve, 0));
      await tracing.flush();
      return memory.spans();
    },
    close: () => harness.close(context)
  };
}

/**
 * About what Workers Observability measures of a span before deciding to
 * drop it: the span's JSON, with each attribute as `{key, value: {…}}`. Every
 * value is taken as a string, whose JSON is within a few bytes of a
 * number's or a boolean's.
 */
export function backendSpanBytes(span: ExportedSpan): number {
  const json = JSON.stringify({
    traceId: span.traceId,
    spanId: span.spanId,
    parentSpanId: span.parentSpanId,
    name: span.name,
    kind: span.kind,
    startTimeUnixNano: String(span.startMs * 1e6),
    endTimeUnixNano: String(span.endMs * 1e6),
    attributes: Object.entries(span.attributes).map(([key, value]) => ({
      key,
      value: { stringValue: String(value) }
    })),
    status: span.status
  });
  return new TextEncoder().encode(json).length;
}

/** Workers Observability's limit for a GenAI span: one this many bytes or more is dropped. */
/**
 * How many runs a tracing holds in memory, started or waiting to start.
 * Queued inputs that were withdrawn, and admissions whose commit failed,
 * stay among them, up to a bound.
 */
export function openRuns(tracing: PiTracing): number {
  const tracer = tracerOf.get(tracing);
  return tracer ? tracer.runs.size + tracer.queued.size : 0;
}

export const BACKEND_MAX_SPAN_BYTES = 2_700_000;
