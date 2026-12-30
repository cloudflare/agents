import { Agent } from "../../index.ts";
import { MANAGED_FIBER_TASK } from "../../fiber-runs";
import type { TaskHandlers, TaskStep } from "../../tasks";
import { noteFacetDrive } from "../helpers/alarm-meter";

/** Holds one Task run open, as a long chat turn does, until told to end. */
abstract class LongRunAgent extends Agent<Cloudflare.Env> {
  /** Called when the attempt of a run started here begins, by run id. */
  readonly #begun = new Map<string, () => void>();
  #end!: () => void;
  readonly #mayEnd = new Promise<void>((resolve) => {
    this.#end = resolve;
  });

  override readonly taskDefinitions = {
    hold: async (_input: undefined, step: TaskStep) => {
      this.#begun.get(step.id)?.();
      await this.#mayEnd;
      return "held";
    }
  } satisfies TaskHandlers;

  /** Start the run; returns once its attempt is executing. */
  async startRun(runId = "long"): Promise<void> {
    const begun = new Promise<void>((resolve) => {
      this.#begun.set(runId, resolve);
    });
    await this.tasks.run("hold", undefined, { runId });
    await begun;
  }

  /** Start a fiber that runs until {@link endRun}; returns once it runs. */
  async startHeldFiber(): Promise<void> {
    const begun = new Promise<void>((resolve) => {
      this.#begun.set("fiber", resolve);
    });
    await this.startFiber(
      "held",
      async () => {
        this.#begun.get("fiber")?.();
        await this.#mayEnd;
      },
      { fiberId: "held" }
    );
    await begun;
  }

  /** Ask Tasks for the fiber's run again: it joins it and checks its wake. */
  async rejoinHeldFiber(): Promise<void> {
    const { accepted } = await this.tasks.run(
      MANAGED_FIBER_TASK as "hold",
      { name: "held" } as never,
      { runId: "held" }
    );
    if (accepted) throw new Error("The held fiber was not running");
  }

  endRun(): void {
    this.#end();
  }
}

/** A sub-agent with a long run of its own. */
export class LongRunFacet extends LongRunAgent {
  override async _cf_routeLifecycle(
    ...[target, envelope]: Parameters<Agent["_cf_routeLifecycle"]>
  ): Promise<unknown> {
    noteFacetDrive(this.name, this.ctx.storage, envelope.payload);
    return super._cf_routeLifecycle(target, envelope);
  }
}

export class LongRunRoot extends LongRunAgent {
  /** Set by a test before its object starts; put back afterwards. */
  static options: { keepAliveIntervalMs?: number } = {};

  async startFacetRun(name: string): Promise<void> {
    await (await this.subAgent(LongRunFacet, name)).startRun();
  }

  async endFacetRun(name: string): Promise<void> {
    await (await this.subAgent(LongRunFacet, name)).endRun();
  }
}
