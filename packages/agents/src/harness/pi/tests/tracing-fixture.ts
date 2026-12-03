import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  type TranscriptContext
} from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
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

/**
 * A `PiHarness` with `tracing`, sending spans to a memory exporter. An
 * object named `raw:…` has a factory that passes its options straight to
 * `Harness.open`, as one written before `instrument` would.
 */
export class PiTracingTestObject extends DurableObject<Cloudflare.Env> {
  readonly #faux = fauxProvider();
  readonly #exporter = memoryExporter();
  readonly harness = new PiHarness({
    harness: ({ storage, context, onWake, instrument }) => {
      const options = {
        models: fauxModels(this.#faux.provider),
        registry: createRegistry(),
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

  /** Keys tracing wrote to the object's storage: none, since it keeps nothing there. */
  tracingKeys(): string[] {
    return [...this.ctx.storage.kv.list({ prefix: "agents.tracing" })].map(
      ([key]) => key
    );
  }
}
