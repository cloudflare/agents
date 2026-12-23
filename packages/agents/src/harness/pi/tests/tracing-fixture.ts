import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type TranscriptContext
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  Harness,
  type ToolRegistration
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { DurableObject } from "cloudflare:workers";
import { Lifecycle, type LifecycleJobContext } from "../../../lifecycle";
import {
  memoryExporter,
  type ExportedSpan
} from "../../../observability/pi/index";
import { setWakeTimingForTests } from "../harness";
import { PiHarness } from "../index";
import { fauxModels, TEST_SETTINGS } from "./faux";
import { TEST_TIMING } from "./timing";

/** Echoes the last user message. */
function echo(context: TranscriptContext) {
  const last = context.messages.filter((m) => m.role === "user").at(-1);
  const text = typeof last?.content === "string" ? last.content : "";
  return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
}

const NoArguments = obj({});

/** Parks for ten minutes. */
const park: ToolRegistration<typeof NoArguments> = {
  name: "park",
  description: "Parks.",
  parameters: NoArguments,
  replay: "safe",
  execute: async () => ({ kind: "sleep", until: Date.now() + 600_000 })
};

/**
 * A `PiHarness` with `tracing`, sending spans to a memory exporter. An
 * object named `raw:…` has a factory that passes its options straight to
 * `Harness.open`, as one written before `instrument` would.
 */
export class PiTracingTestObject extends DurableObject<Cloudflare.Env> {
  readonly #faux = fauxProvider();
  readonly #exporter = memoryExporter();
  /** What `identifyTool` knows: gone when the object restarts. */
  #parking = false;
  readonly harness = new PiHarness({
    harness: ({ storage, context, onWake, instrument }) => {
      const registry = createRegistry();
      // SAFETY: erasing the parameters is how a host lists tools.
      registry.install({ name: "park", tools: [park as ToolRegistration] });
      const options = {
        models: fauxModels(this.#faux.provider),
        registry,
        settings: TEST_SETTINGS
      };
      return Harness.open(
        storage,
        this.ctx.id.name?.startsWith("raw:")
          ? { ...options, onWake }
          : instrument(options),
        context
      );
    },
    // An object named `named:…` names its agent; others take the class name.
    ...(this.ctx.id.name?.startsWith("named:") ? { agentName: "Support" } : {}),
    defaults: { model: this.#faux.getModel() },
    // An object named `hung:…` exports to a sink that never answers.
    tracing: {
      exporter: this.ctx.id.name?.startsWith("hung:")
        ? { ingest: () => new Promise<Response>(() => {}) }
        : this.#exporter,
      identifyTool: () =>
        this.#parking ? { name: "lot.park", type: "extension" } : undefined,
      messages: false
    }
  });
  readonly lifecycle = Lifecycle.install(this).use(this.harness);

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    setWakeTimingForTests(this.harness, TEST_TIMING);
    this.#faux.setResponses(Array.from({ length: 50 }, () => echo));
  }

  async prompt(text: string, session?: string): Promise<string> {
    const response = await this.harness.prompt(text, { session });
    return response.status;
  }

  /** Submits an input whose tool call parks, and resolves once it has. */
  async park(): Promise<void> {
    this.#parking = true;
    this.#faux.setResponses([
      fauxAssistantMessage(fauxToolCall("park", {}), { stopReason: "toolUse" })
    ]);
    await this.harness.submit("Park.");
    for (let i = 0; i < 100 && this.tracingKeys().length === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    // Let the park commit.
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  async abort(): Promise<void> {
    await this.harness.abort();
  }

  async createSession(): Promise<string> {
    return (await this.harness.sessions.create()).id;
  }

  /** Spans sent so far, once the harness has nothing left to run. */
  async spans(): Promise<ExportedSpan[]> {
    // The wake job flushes once pi is idle.
    for (let i = 0; i < 100; i++) {
      if ((await this.ctx.storage.getAlarm()) === null) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return this.#exporter.spans();
  }

  /** Whether a run of the wake job returns within `ms`. */
  async wakeReturnsWithin(ms: number): Promise<boolean> {
    const context = {
      job: { id: "pi-wake", fn: "wake" },
      attempt: 1
    } as unknown as LifecycleJobContext;
    return Promise.race([
      this.harness.onJob(context).then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), ms))
    ]);
  }

  /** Keys tracing has in the object's storage: only identified tool calls still running. */
  tracingKeys(): string[] {
    return [...this.ctx.storage.kv.list({ prefix: "agents.tracing" })].map(
      ([key]) => key
    );
  }
}
