import { Agent } from "../../index.ts";
import type { TaskHandlers } from "../../tasks";
import { noteFacetDrive } from "../helpers/alarm-meter";

/** Holds one Task run open, as a long chat turn does, until told to end. */
abstract class LongRunAgent extends Agent<Cloudflare.Env> {
  #began!: () => void;
  #end!: () => void;
  readonly #hasBegun = new Promise<void>((resolve) => {
    this.#began = resolve;
  });
  readonly #mayEnd = new Promise<void>((resolve) => {
    this.#end = resolve;
  });

  override readonly taskDefinitions = {
    hold: async () => {
      this.#began();
      await this.#mayEnd;
      return "held";
    }
  } satisfies TaskHandlers;

  /** Start the run; returns once its attempt is executing. */
  async startRun(): Promise<void> {
    await this.tasks.run("hold", undefined, { runId: "long" });
    await this.#hasBegun;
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
  async startFacetRun(name: string): Promise<void> {
    await (await this.subAgent(LongRunFacet, name)).startRun();
  }

  async endFacetRun(name: string): Promise<void> {
    await (await this.subAgent(LongRunFacet, name)).endRun();
  }
}
