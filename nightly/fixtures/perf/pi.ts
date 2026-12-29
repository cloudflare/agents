/**
 * The perf probe's Pi app: a plain Durable Object with the Pi harness
 * (`agents/harness/pi`) on its durable store, on a scripted model. Its
 * storage is metered from construction, as the other classes' is, so its
 * rows can be read beside Think's from one meter.
 *
 * It is bundled for this repository's build only (worker-main.ts).
 */
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type AssistantMessage,
  type TranscriptContext
} from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { num, obj } from "@earendil-works/pi-schema";
import {
  createRegistry,
  Harness,
  type ToolRegistration
} from "@earendil-works/pi-durable";
import { DurableObject } from "cloudflare:workers";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { Meter } from "./meter";
import { measure, rest, type Host } from "./worker";

const MultiplyParameters = obj({ value: num() });

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return (content as { type: string; text?: string }[])
    .map((c) => (c.type === "text" ? (c.text ?? "") : ""))
    .join("");
}

/**
 * The scripted model: `tool` calls the one server tool and then answers
 * with its result; `long <n>` answers with about `n` tokens; anything else
 * is echoed.
 */
function script(
  context: TranscriptContext,
  called: (long: boolean) => void
): AssistantMessage {
  const messages = context.messages.filter((m) => m.role !== "system");
  const last = messages.at(-1);
  if (last?.role === "toolResult") {
    return fauxAssistantMessage([
      fauxText(`tool said: ${textOf(last.content)}`)
    ]);
  }
  const prompt = last?.role === "user" ? textOf(last.content) : "";
  called(prompt.startsWith("long "));
  if (prompt === "tool") {
    return fauxAssistantMessage([fauxToolCall("multiply", { value: 4 })], {
      stopReason: "toolUse"
    });
  }
  const long = /^long (\d+)$/.exec(prompt);
  if (long) {
    // The provider cuts text into tokens of 3 characters.
    return fauxAssistantMessage([fauxText("abc".repeat(Number(long[1])))]);
  }
  return fauxAssistantMessage([fauxText(`echo: ${prompt}`)]);
}

export class PerfPi extends DurableObject {
  // First, so every statement of the harness below is counted.
  readonly meter = (() => {
    const meter = new Meter();
    meter.install(this.ctx.storage);
    return meter;
  })();
  // Fast, so a long reply is a matter of chunks and not of waiting.
  readonly #faux = fauxProvider({
    tokensPerSecond: 2000,
    tokenSize: { min: 3, max: 3 }
  });
  readonly registry = createRegistry();
  /** When this instance's model began a long reply, for the driver that resets the object mid-reply. */
  #longReplySince: number | undefined;
  /** Model calls this instance has made: a recovery makes at least one. */
  #modelCalls = 0;
  readonly harness = new PiHarness({
    harness: ({ storage, context, onWake }) => {
      const multiply: ToolRegistration<typeof MultiplyParameters> = {
        name: "multiply",
        description: "Multiply a number by three.",
        parameters: MultiplyParameters,
        replay: "safe",
        async execute({ value }) {
          return { output: [{ type: "text", text: String(value * 3) }] };
        }
      };
      this.registry.install({ name: "perf", tools: [multiply] });
      const models = createModels();
      models.setProvider(this.#faux.provider);
      return Harness.open(
        storage,
        { models, registry: this.registry, onWake },
        context
      );
    },
    defaults: { model: this.#faux.getModel() }
  });
  readonly lifecycle = Lifecycle.install(this).use(this.harness);

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    const respond = (context: TranscriptContext) =>
      script(context, (long) => {
        this.#modelCalls++;
        if (long) this.#longReplySince ??= Date.now();
      });
    this.#faux.setResponses(Array.from({ length: 5000 }, () => respond));
  }

  host(): Host {
    return { meter: this.meter, ctx: this.ctx };
  }

  /** One turn; a turn Pi did not finish is a failed row. */
  async #turn(text: string) {
    let response: Awaited<ReturnType<PiHarness["prompt"]>>;
    try {
      response = await this.harness.prompt(text);
    } finally {
      // No reply is streaming once the turn is over.
      this.#longReplySince = undefined;
    }
    if (response.status !== "done") {
      throw new Error(`the turn ended ${response.status}, not done`);
    }
    return { status: response.status, chars: (response.text ?? "").length };
  }

  /**
   * `short`, `tool` and `long <tokens>` are one turn each; `seed <n>` runs
   * `n` short turns (Pi has no call that stores a turn without running
   * it); `awaitIdle` waits for a turn a reset cut to finish; `noop` reads
   * the counts.
   */
  async perf(scenario: string, arg?: unknown, opts?: { reset?: boolean }) {
    const h = this.host();
    switch (scenario) {
      case "short":
        return measure(h, () => this.#turn("hello"), opts);
      case "tool":
        return measure(h, () => this.#turn("tool"), opts);
      case "long":
        return measure(
          h,
          () => this.#turn(`long ${Number(arg ?? 2000)}`),
          opts
        );
      case "seed":
        return measure(
          h,
          async () => {
            for (let i = 0; i < Number(arg ?? 10); i++) {
              await this.#turn("hello");
            }
            return null;
          },
          opts
        );
      case "awaitIdle":
        return measure(
          h,
          async () => {
            // The start wakes the turn the reset cut: wait until Pi has
            // nothing running and nothing due.
            const pi = await this.harness.pi();
            const deadline = Date.now() + 60_000;
            for (;;) {
              const wake = (await pi.wake()) as {
                active: boolean;
                at?: number;
              };
              if (!wake.active && wake.at === undefined) {
                // Idle with no model call here means nothing was recovered
                // (the reset landed before the turn was stored).
                if (this.#modelCalls === 0) {
                  throw new Error("idle, but no turn was recovered");
                }
                return { wake, modelCalls: this.#modelCalls };
              }
              // A recovery that never settles is a failed row, not a
              // finished one.
              if (Date.now() > deadline) {
                throw new Error("the cut turn did not settle in 60 s");
              }
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
          },
          opts
        );
      case "noop":
        // The harness opens on first use: opened here, outside the counts
        // when they are reset, so a turn after it is a turn alone (its
        // start is the `startup` rows').
        await this.harness.pi();
        return measure(h, async () => null, opts);
      default:
        throw new Error(`unknown scenario ${scenario}`);
    }
  }

  async perfAbort() {
    await this.ctx.storage.sync();
    this.ctx.abort("perf: reset");
  }
  async perfStreaming() {
    // Only once the model has been streaming the long reply for a while:
    // a reset before the turn is stored leaves nothing to recover.
    return {
      streaming:
        this.#longReplySince !== undefined &&
        Date.now() - this.#longReplySince > 300
    };
  }
  async perfSinceStart() {
    // The harness opens lazily: open it, so a start's cost is counted.
    await this.harness.pi();
    return {
      doId: this.ctx.id.toString(),
      constructedAt: this.meter.constructedAt,
      counts: this.meter.snapshot(),
      top: this.meter.topStatements(),
      ...(await rest(this.host()))
    };
  }
}
