/**
 * The perf probe's direct app: a plain Durable Object with ThinkHarness,
 * WebSockets and ThinkChat on the Lifecycle, with no Think class around
 * them. Its storage is metered from construction, as the other classes are.
 *
 * It is bundled for this repository's build only (worker-main.ts): the
 * latest release has no `ThinkChat`.
 */
import { DurableObject } from "cloudflare:workers";
import { ThinkChat, ThinkHarness } from "agents/harness/think";
import { Lifecycle } from "agents/lifecycle";
import { WebSockets } from "agents/websockets";
import { Meter } from "./meter";
import { fakeModel, streamed } from "./model";
import { measure, rest, tools, type Host } from "./worker";

export class PerfDirect extends DurableObject {
  // First, so every statement of the capabilities below is counted.
  readonly meter = (() => {
    const meter = new Meter();
    meter.install(this.ctx.storage);
    return meter;
  })();
  readonly harness = new ThinkHarness({
    model: fakeModel(),
    system: "perf",
    tools: tools()
  });
  readonly webSockets = new WebSockets();
  readonly chat = new ThinkChat({
    harness: this.harness,
    webSockets: this.webSockets
  });
  readonly lifecycle = Lifecycle.install(this)
    .use(this.harness)
    .use(this.webSockets)
    .use(this.chat);

  host(): Host {
    return { meter: this.meter, ctx: this.ctx };
  }

  /** The turns come from a tab; the driver reads the counts with `noop`. */
  async perf(scenario: string, _arg?: unknown, opts?: { reset?: boolean }) {
    if (scenario !== "noop") throw new Error(`unknown scenario ${scenario}`);
    return measure(this.host(), async () => null, opts);
  }
  async perfAbort() {
    await this.ctx.storage.sync();
    this.ctx.abort("perf: reset");
  }
  async perfStreaming() {
    return { streaming: streamed.open > 0 };
  }
  async perfSinceStart() {
    return {
      doId: this.ctx.id.toString(),
      constructedAt: this.meter.constructedAt,
      counts: this.meter.snapshot(),
      top: this.meter.topStatements(),
      ...(await rest(this.host()))
    };
  }
}
